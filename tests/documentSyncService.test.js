// tests/documentSyncService.test.js
//
/**
 * services/documentSyncService.js — the Dropbox → registry sync engine
 * (Documents S2).
 *
 * WHAT MATTERS HERE
 *   - MODE IS DERIVED FROM CURSOR PRESENCE. Not a stored flag. This is the
 *     recovery mechanism, not a shortcut: a 409 `reset` clears the cursor,
 *     which drops the root back into backfill mode, which is emissions-OFF —
 *     so a forced re-list of 121,000 files cannot storm the trigger engine.
 *     If mode selection ever stops keying on the cursor, that safety property
 *     silently disappears.
 *   - THE CURSOR IS PERSISTED PER PAGE. There is no long-running backfill
 *     process anywhere in this architecture — a "job execution" is a slice of
 *     one poll tick. Resumability IS the design, so a crash between pages
 *     must lose nothing and re-do nothing.
 *   - path/not_found ON A ROOT IS AN EMPTY ROOT, NOT AN ERROR. Three of the
 *     seven seeded roots do not exist in Dropbox yet (lazily created by the
 *     upload / e-sign / forms ladders). Treating that as failure would park
 *     three roots in a permanent error state forever.
 *   - LONGEST-PREFIX ATTRIBUTION AT SEGMENT BOUNDARIES. The firm's folders are
 *     named "  Smith, John - 12345 -  Chapter 7"; a second case for the same
 *     client gets a longer name with the SAME PREFIX. A naive startsWith
 *     files documents against the wrong client's case, silently.
 *   - THE CLAIM. Poll ticks overlap and the function is hand-callable, so two
 *     runners must never walk one root.
 *   - THE KILL SWITCH IS FAIL-CLOSED. Absent means off.
 *
 * NO network, NO real DB. dropboxService, alerting and domainEvents are
 * jest.mock'd; documentService is REAL, so the bulk/emission contracts are
 * exercised end to end rather than stubbed past. The db stub keeps a live
 * Map of documents so id assignment and getByExternal behave like a database
 * instead of a fixture.
 *
 * Run:
 *   npx jest tests/documentSyncService.test.js
 */

'use strict';

jest.mock('../services/dropboxService', () => ({
  listFolderPage:     jest.fn(),
  listFolderContinue: jest.fn(),
  getSharedLinkMetadata: jest.fn(),
  // S3.2: addRoot stats the path before creating the root.
  getMetadata:        jest.fn(),
  // THE REAL normalizePath, not a stand-in. Root validation depends on its
  // exact behaviour — specifically that it NEVER touches whitespace, because
  // this firm's folders are named "  Active Cases" and a stub that trimmed
  // would let a test pass against a path the engine could never open.
  normalizePath: jest.requireActual('../services/dropboxService').normalizePath,
  // The real predicates are pure and worth exercising, not stubbing.
  isCursorResetError: (err) => !!err && err.status === 409 &&
    ((err.dropboxError && err.dropboxError['.tag'] === 'reset') ||
     String(err.errorSummary || '').startsWith('reset')),
  isPathNotFoundError: (err) => !!err && err.status === 409 &&
    String(err.errorSummary || '').startsWith('path/not_found'),
  // REAL, not a stub: syncAll's alert severity turns on this verdict, and a
  // stub that graded everything transient would silence the page that alert
  // 153 was supposed to be (had it repeated).
  isTransientError: jest.requireActual('../services/dropboxService').isTransientError,
}));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(async () => {}) }));
jest.mock('../lib/domainEvents', () => ({
  emit: jest.fn(async () => {}),
  buildChanges: jest.requireActual('../lib/domainEvents').buildChanges,
}));

const dropbox      = require('../services/dropboxService');
const { alert }    = require('../lib/alerting');
const domainEvents = require('../lib/domainEvents');
const sync         = require('../services/documentSyncService');

// ─────────────────────────────────────────────────────────────
// Stub pool
// ─────────────────────────────────────────────────────────────

/**
 * SQL-text-dispatching stub with a LIVE documents map.
 *
 * Keeping real state (rather than scripting each SELECT) is what lets the
 * incremental path run for real: getByExternal returns null before the
 * INSERT and the row after it, so upsertFromEntry's created/updated decision
 * — and therefore its emission — is genuine rather than asserted into place.
 */
function makeDb({
  roots = [],
  cache = [],
  docs = new Map(),
  unlinked = [],
  settings = {},
  deletedRows = 0,
} = {}) {
  const calls = [];
  let nextId = 1;
  for (const d of docs.values()) nextId = Math.max(nextId, d.id + 1);

  const db = {
    entityFolderWrites: [],
    calls,
    docs,
    roots,
    cacheRows: cache,
    sqls: () => calls.map(c => c.sql),
    find: (needle) => calls.find(c => c.sql.includes(needle)),
    all:  (needle) => calls.filter(c => c.sql.includes(needle)),
    /** How many claim UPDATEs matched — scripted by the test via claimWins. */
    claimWins: true,
    /** affectedRows the reconciler's DELETE reports (S3.1). */
    pathLinksDropped: 0,

    query: async (sql, params = []) => {
      const flat = String(sql).replace(/\s+/g, ' ').trim();
      calls.push({ sql: flat, params });

      // ── document_sync_roots ────────────────────────────────────────────
      if (/^UPDATE document_sync_roots SET syncing_since = NOW\(\)/.test(flat)) {
        return [{ affectedRows: db.claimWins ? 1 : 0 }];
      }
      // APPLIED, not merely acknowledged: setRootEnabled writes and then
      // re-reads through getRoot, so a stub that returned affectedRows without
      // moving the row would let a broken write assert as a successful one.
      if (/^UPDATE document_sync_roots SET enabled = \?/.test(flat)) {
        const hit = roots.find(r => String(r.id) === String(params[1]));
        if (hit) hit.enabled = params[0];
        return [{ affectedRows: hit ? 1 : 0 }];
      }
      if (/^UPDATE document_sync_roots/.test(flat)) return [{ affectedRows: 1 }];
      if (/^SELECT \* FROM document_sync_roots WHERE id/.test(flat)) {
        return [roots.filter(r => String(r.id) === String(params[0]))];
      }
      if (/^SELECT \* FROM document_sync_roots/.test(flat)) {
        return [roots.filter(r => r.enabled)];
      }
      if (/^SELECT id, path FROM document_sync_roots/.test(flat)) {
        return [roots.filter(r => r.enabled).map(r => ({ id: r.id, path: r.path }))];
      }

      // ── S3.2 roots admin ───────────────────────────────────────────────
      // NOTE the ordering against the two patterns above: listRoots selects
      // named columns and must return DISABLED roots too (the panel manages
      // them), where `SELECT *` returns only enabled ones for the rotation.
      if (/^SELECT id, path, note, enabled, backfill_done/.test(flat)) {
        const wanted = /WHERE id = \?/.test(flat)
          ? roots.filter(r => String(r.id) === String(params[0]))
          : roots;
        return [wanted.map(r => ({
          id: r.id, path: r.path, note: r.note, enabled: r.enabled,
          backfill_done: r.backfill_done, syncing_since: r.syncing_since,
          last_sync_at: r.last_sync_at, last_error: r.last_error, stats: r.stats,
          created_at: r.created_at || null,
          has_cursor: r.sync_cursor ? 1 : 0,
        }))];
      }
      if (/^SELECT id, path, note, enabled FROM document_sync_roots/.test(flat)) {
        return [roots.map(r => ({
          id: r.id, path: r.path, note: r.note, enabled: r.enabled,
        }))];
      }
      if (/^INSERT INTO document_sync_roots/.test(flat)) {
        const id = Math.max(0, ...roots.map(r => r.id)) + 1;
        roots.push({
          id, path: params[0], note: params[1], enabled: 1, backfill_done: 0,
          sync_cursor: null, last_sync_at: null, last_error: null,
          syncing_since: null, stats: null,
        });
        return [{ insertId: id, affectedRows: 1 }];
      }

      // ── S3.2 diagnostics (job_results / scheduled_jobs) ────────────────
      if (/FROM scheduled_jobs/.test(flat)) return [db.jobRows || []];
      if (/FROM job_results/.test(flat))    return [db.resultRows || []];

      // ── attributionReport ──────────────────────────────────────────────
      if (/LEFT JOIN document_links dl ON dl\.link_type = 'case'/.test(flat)) {
        return [db.zeroAttribution || []];
      }
      if (/^SELECT COUNT\(\*\) AS cached FROM (?:case_folder_cache|entity_folders)/.test(flat)) {
        return [[{ cached: (db.cacheRows || []).length }]];
      }
      if (/^SELECT d\.id, d\.path_lower, d\.status/.test(flat)) {
        const after = params[0];
        return [(db.scanRows || []).filter(r => r.id > after)];
      }

      // ── the binding (entity_folders): every read AND every write (D3d-2) ──
      // the refresh's candidate scan: the bindings' links (the test seeds them as db.caseRows {case_id, case_dropbox})
      if (/^SELECT f\.entity_id AS case_id, f\.human_link AS link FROM entity_folders f/.test(flat)) {
        return [(db.caseRows || []).map(r => ({ case_id: r.case_id, link: r.case_dropbox }))];
      }
      if (/FROM entity_folders/.test(flat)) return [cache];
      if (/^INSERT INTO entity_folders/.test(flat)) { db.entityFolderWrites.push(['insert', params]); return [{ affectedRows: 1 }]; }
      if (/^UPDATE entity_folders/.test(flat)) { db.entityFolderWrites.push(['update', params]); return [{ affectedRows: 1 }]; }

      // ── documents ──────────────────────────────────────────────────────
      if (/^SELECT \* FROM documents WHERE source = \? AND external_id = \?/.test(flat)) {
        const hit = docs.get(String(params[1]));
        return [hit ? [hit] : []];
      }
      if (/^SELECT \* FROM documents WHERE id = \?/.test(flat)) {
        const hit = [...docs.values()].find(d => d.id === params[0]);
        return [hit ? [hit] : []];
      }
      if (/^SELECT id, external_id/.test(flat)) {
        const wanted = new Set((params[1] || []).map(String));
        return [[...docs.values()]
          .filter(d => wanted.has(d.external_id))
          .map(d => ({ id: d.id, external_id: d.external_id, path_lower: d.path_lower }))];
      }
      if (/^SELECT d\.id, d\.path_lower FROM documents d/.test(flat)) {
        return [unlinked];
      }
      if (/^INSERT INTO documents/.test(flat)) {
        // 13 params per row for both the single and bulk statements.
        for (let i = 0; i + 12 < params.length; i += 13) {
          const extId = String(params[i + 1]);
          const prior = docs.get(extId);
          docs.set(extId, {
            id: prior ? prior.id : nextId++,
            source: params[i], external_id: extId, name: params[i + 2],
            path: params[i + 3], path_lower: params[i + 4], path_hash: params[i + 5],
            ext: params[i + 6], mime: params[i + 7] ?? (prior ? prior.mime : null),
            size: params[i + 8], content_hash: params[i + 9], rev: params[i + 10],
            server_modified: params[i + 11], status: params[i + 12],
            title: null, doc_type: null, tags: null, ai_meta: null, shared_link: null,
          });
        }
        return [{ affectedRows: 1 }];
      }
      if (/^UPDATE documents SET pending_delete_at = NOW\(\)/.test(flat)) {
        // SYNC-1: markDeletedByPath issues TWO statements per delete entry
        // (exact path_hash arm, then LIKE prefix arm). Report rows only on
        // the prefix arm so `deletedRows` stays a per-ENTRY count in tests.
        return [{ affectedRows: /LIKE/.test(flat) ? deletedRows : 0 }];
      }

      // ── SYNC-1 grace-promotion sweeper (documents_sync full pass) ──────
      if (/^UPDATE documents SET status = 'deleted', pending_delete_at = NULL/.test(flat)) {
        return [{ affectedRows: db.pendingPromoted || 0 }];
      }

      // ── document_links ─────────────────────────────────────────────────
      if (/^INSERT INTO document_links/.test(flat)) return [{ affectedRows: 1 }];
      if (/^SELECT \* FROM document_links/.test(flat)) return [[]];
      // S3.1 move reconciliation. `pathLinksDropped` is what the DELETE
      // reports; tests set it to say "there WAS a stale path-link here".
      if (/^DELETE FROM document_links/.test(flat)) {
        return [{ affectedRows: db.pathLinksDropped || 0 }];
      }

      // ── app_settings (kill switch + sweep watermark) ───────────────────
      if (/FROM app_settings WHERE `key` = \?/.test(flat)) {
        const v = settings[params[0]];
        return [v === undefined ? [] : [{ value: v }]];
      }
      if (/^INSERT INTO app_settings/.test(flat)) {
        settings[params[0]] = params[1];
        return [{ affectedRows: 1 }];
      }

      throw new Error('stubDb: unhandled SQL: ' + flat.slice(0, 120));
    },
  };
  return db;
}

const root = (over = {}) => ({
  id: 1,
  path: '/  Law Office/   Cases/  Active Cases',
  note: null,
  enabled: 1,
  sync_cursor: null,
  backfill_done: 0,
  last_sync_at: null,
  last_error: null,
  syncing_since: null,
  stats: null,
  ...over,
});

/** A Dropbox FileMetadata as list_folder returns one. */
const file = (pathLower, over = {}) => ({
  '.tag': 'file',
  id: `id:${pathLower}`,
  name: pathLower.slice(pathLower.lastIndexOf('/') + 1),
  path_display: pathLower,
  path_lower: pathLower,
  size: 100,
  content_hash: 'c'.repeat(64),
  rev: 'rev1',
  server_modified: '2026-08-01T10:00:00Z',
  ...over,
});

const folder  = (pathLower, id) => ({
  '.tag': 'folder', id, name: pathLower.slice(pathLower.lastIndexOf('/') + 1),
  path_display: pathLower, path_lower: pathLower,
});
const deleted = (pathLower) => ({ '.tag': 'deleted', name: 'x', path_lower: pathLower, path_display: pathLower });

const page = (entries, cursor, hasMore = false) => ({ entries, cursor, has_more: hasMore });

const dbxError = (status, summary, dropboxError = null) => {
  const e = new Error(`dropbox: POST /2/files/list_folder → ${status}: ${summary}`);
  e.status = status; e.errorSummary = summary; e.dropboxError = dropboxError;
  return e;
};

beforeEach(() => {
  // resetAllMocks, NOT clearAllMocks: clear only wipes recorded calls and
  // LEAVES IMPLEMENTATIONS IN PLACE, so a mockResolvedValue set by one test
  // silently serves the next one — which is how a test that never mocked
  // listFolderContinue can still "pass" against a stale page fixture. The
  // two pure predicates in the mock factory are plain functions and survive.
  jest.resetAllMocks();
  domainEvents.emit.mockImplementation(async () => {});
  alert.mockImplementation(async () => {});
});

const emittedTypes = () => domainEvents.emit.mock.calls.map(c => c[1]);

// ─────────────────────────────────────────────────────────────
// _matchByPath — the path attribution strategy
// ─────────────────────────────────────────────────────────────

describe('_matchByPath — longest prefix at SEGMENT boundaries', () => {
  const cacheOf = (...paths) => new Map(paths.map(p => [p, { case_id: p, path_lower: p }]));

  test('THE NESTED-LOOKALIKE TRAP: "  case a" must not swallow "  case ab"', () => {
    // The firm names folders "  Smith, John - 12345 -  Chapter 7". A second
    // case for the same client is a LONGER name with the same prefix. A bare
    // startsWith files the second client's documents against the first.
    const cache = cacheOf('/x/  case a');
    expect(sync._matchByPath(cache, '/x/  case ab/f.pdf')).toBeNull();
    expect(sync._matchByPath(cache, '/x/  case a/f.pdf').case_id).toBe('/x/  case a');
  });

  test('with BOTH cached, each file lands on its own case', () => {
    const cache = cacheOf('/x/  case a', '/x/  case ab');
    expect(sync._matchByPath(cache, '/x/  case a/f.pdf').case_id).toBe('/x/  case a');
    expect(sync._matchByPath(cache, '/x/  case ab/f.pdf').case_id).toBe('/x/  case ab');
  });

  test('nested folders resolve to the INNERMOST cached case', () => {
    const cache = cacheOf('/x/  case a', '/x/  case a/  adversary b');
    expect(sync._matchByPath(cache, '/x/  case a/  adversary b/  docket/f.pdf').case_id)
      .toBe('/x/  case a/  adversary b');
  });

  test('files in a subfolder of a case folder still attribute to the case', () => {
    const cache = cacheOf('/x/  case a');
    expect(sync._matchByPath(cache, '/x/  case a/  docket/  2026/f.pdf').case_id).toBe('/x/  case a');
  });

  test('no match, empty cache, and a null path are all null (never a guess)', () => {
    expect(sync._matchByPath(cacheOf('/x/  case a'), '/y/  other/f.pdf')).toBeNull();
    expect(sync._matchByPath(new Map(), '/x/  case a/f.pdf')).toBeNull();
    expect(sync._matchByPath(cacheOf('/x/  case a'), null)).toBeNull();
  });

  test('leading and embedded spaces are load-bearing, never trimmed', () => {
    const cache = cacheOf('/  law office/   cases/  active cases/  smith, john - 12345');
    expect(sync._matchByPath(cache, '/  law office/   cases/  active cases/  smith, john - 12345/a.pdf'))
      .not.toBeNull();
    // The same path with the spaces collapsed is a DIFFERENT folder.
    expect(sync._matchByPath(cache, '/law office/cases/active cases/smith, john - 12345/a.pdf'))
      .toBeNull();
  });
});

describe('_underRoot', () => {
  test('is segment-boundary safe in both directions', () => {
    expect(sync._underRoot('/a/b/c.pdf', '/a/b')).toBe(true);
    expect(sync._underRoot('/a/b', '/a/b')).toBe(true);
    expect(sync._underRoot('/a/bc/d.pdf', '/a/b')).toBe(false);
    expect(sync._underRoot(null, '/a/b')).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────
// _matchCase — the dispatch on the provider's attribution strategy (D4)
// ─────────────────────────────────────────────────────────────

describe('_matchCase — dispatched on provider.attribution', () => {
  const sources = require('../services/documentSourceService');
  const real = sources.get('dropbox');
  const as = (attribution) => sources.register('dropbox', { ...real, attribution });
  afterEach(() => { sources.register('dropbox', real); });

  const cache = {
    byPath:  new Map([['/x/  case a', { case_id: 'A-by-path' }]]),
    byExtId: new Map([['id:outer', { case_id: 'OUTER' }], ['id:inner', { case_id: 'INNER' }]]),
  };
  // One entry that the two strategies answer DIFFERENTLY, so a dispatch that
  // ignored the declaration cannot pass both halves.
  const entry = { path_lower: '/x/  case a/f.pdf', ancestors: ['id:sub', 'id:inner', 'id:outer'] };

  test('Dropbox declares path, and the entry is matched by where it lives', () => {
    expect(real.attribution).toBe('path');
    expect(sync._matchCase(cache, entry).case_id).toBe('A-by-path');
    expect(sync._matchCase(cache, { path_lower: '/y/f.pdf', ancestors: ['id:inner'] })).toBeNull();
  });

  test('an ancestry provider is matched by parent id, nearest bound folder first, names ignored', () => {
    as('ancestry');
    expect(sync._matchCase(cache, entry).case_id).toBe('INNER');
    expect(sync._matchCase(cache, { path_lower: '/x/  case a/f.pdf', ancestors: ['id:outer'] }).case_id).toBe('OUTER');
    expect(sync._matchCase(cache, { path_lower: '/x/  case a/f.pdf', ancestors: ['id:elsewhere'] })).toBeNull();
    expect(sync._matchCase(cache, { path_lower: '/x/  case a/f.pdf' })).toBeNull();
    expect(sync._matchCase({ byPath: cache.byPath }, entry)).toBeNull();
  });

  test('a strategy the engine does not have THROWS — never a silent "no owner"', () => {
    as('metadata');
    expect(() => sync._matchCase(cache, entry)).toThrow(/attribution 'metadata'/);
    as(undefined);
    expect(() => sync._matchCase(cache, entry)).toThrow(/attribution 'undefined'/);
    as('constructor');
    expect(() => sync._matchCase(cache, entry)).toThrow(/attribution 'constructor'/);
  });

  test('the engine reaches its provider only through the seam: no driver is required or called by name', () => {
    const src = require('fs').readFileSync(require.resolve('../services/documentSyncService'), 'utf8');
    expect(src).not.toMatch(/require\(['"]\.\/dropboxService['"]\)/);
    expect(src).not.toMatch(/\bdropbox\.[a-zA-Z_]+\(/);
    expect(src.match(/sources\.get\(SOURCE\)/g)).toHaveLength(1);
  });

  test('_matchByAncestry: null ids are skipped, a non-array chain and an empty cache are null', () => {
    expect(sync._matchByAncestry(cache.byExtId, [null, undefined, 'id:outer']).case_id).toBe('OUTER');
    expect(sync._matchByAncestry(cache.byExtId, 'id:outer')).toBeNull();
    // ids are compared as text: a provider handing numbers still finds the row keyed by its stored string
    expect(sync._matchByAncestry(new Map([['42', { case_id: 'N' }]]), [42]).case_id).toBe('N');
    expect(sync._matchByAncestry(new Map(), ['id:outer'])).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────
// The claim
// ─────────────────────────────────────────────────────────────

describe('syncRoot — claim', () => {
  test('claims with a conditional UPDATE bounded by the stale window', async () => {
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderPage.mockResolvedValue(page([], 'cur1', false));

    await sync.syncRoot(db, root());

    const claim = db.calls[0];
    expect(claim.sql).toContain('UPDATE document_sync_roots SET syncing_since = NOW()');
    expect(claim.sql).toContain('syncing_since IS NULL OR syncing_since < NOW() - INTERVAL ? MINUTE');
    expect(claim.params).toEqual([1, sync.CLAIM_STALE_MIN]);
  });

  test('losing the claim returns skipped and touches NOTHING else', async () => {
    const db = makeDb({ roots: [root()] });
    db.claimWins = false;

    const out = await sync.syncRoot(db, root());

    expect(out).toEqual({ root_id: 1, path: root().path, skipped: true, reason: 'claimed_elsewhere' });
    expect(db.calls.length).toBe(1);                 // the claim attempt, nothing more
    expect(dropbox.listFolderPage).not.toHaveBeenCalled();
  });

  test('the claim is REFRESHED after every page so a long root cannot expire mid-walk', async () => {
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderPage.mockResolvedValue(page([file('/a/1.pdf')], 'c1', true));
    dropbox.listFolderContinue.mockResolvedValue(page([file('/a/2.pdf')], 'c2', false));

    await sync.syncRoot(db, root());

    const cursorWrites = db.all('SET sync_cursor = ?, syncing_since = NOW()');
    expect(cursorWrites.length).toBe(2);
    expect(cursorWrites.map(c => c.params[0])).toEqual(['c1', 'c2']);
  });

  test('the claim is RELEASED on success and on failure alike', async () => {
    const okDb = makeDb({ roots: [root()] });
    dropbox.listFolderPage.mockResolvedValue(page([], 'c1', false));
    await sync.syncRoot(okDb, root());
    expect(okDb.find('last_sync_at = NOW()').sql).toContain('syncing_since = NULL');

    const badDb = makeDb({ roots: [root()] });
    dropbox.listFolderPage.mockRejectedValue(new Error('boom'));
    await sync.syncRoot(badDb, root());
    expect(badDb.find('SET last_error = ?').sql).toContain('syncing_since = NULL');
  });
});

// ─────────────────────────────────────────────────────────────
// Mode selection
// ─────────────────────────────────────────────────────────────

describe('syncRoot — mode is derived from cursor presence', () => {
  test('NULL cursor → backfill: list_folder, bulk write, ZERO emissions', async () => {
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderPage.mockResolvedValue(
      page([file('/a/1.pdf'), file('/a/2.pdf')], 'c1', false));

    const out = await sync.syncRoot(db, root({ sync_cursor: null }));

    expect(out.mode).toBe('backfill');
    expect(dropbox.listFolderPage).toHaveBeenCalledTimes(1);
    expect(dropbox.listFolderContinue).not.toHaveBeenCalled();
    expect(out.files).toBe(2);
    // The entire point: 150,000 pre-existing files are not news.
    expect(domainEvents.emit).not.toHaveBeenCalled();
    // One multi-VALUES statement, not one per file.
    expect(db.all('INSERT INTO documents').length).toBe(1);
  });

  // ── THE MODE-FLIP BUG ────────────────────────────────────────────────
  // Deriving the WRITE POLICY from cursor presence looked right and was
  // wrong: a backfill stopped by the page budget persists a cursor, so the
  // next tick treated a root with ~100k unlisted files as "already
  // backfilled" and started emitting document.created for each one, at ~47x
  // the cost per page. Write policy now keys on backfill_done; only the API
  // call keys on the cursor.

  test('a BUDGET-STOPPED backfill stays backfill on the next tick', async () => {
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderPage.mockResolvedValue(page([file('/a/1.pdf')], 'c1', true));

    const first = await sync.syncRoot(db, root(), { maxPages: 1 });
    expect(first.stop).toBe('page_cap');
    expect(first.backfill_completed).toBeUndefined();
    // The cursor now exists. Under the old rule that alone flipped the mode.
    expect(db.all('SET sync_cursor = ?').length).toBe(1);
    expect(db.find('last_sync_at = NOW()').sql).not.toContain('backfill_done = 1');

    dropbox.listFolderContinue.mockResolvedValue(page([file('/a/2.pdf')], 'c2', true));
    const second = await sync.syncRoot(db, root({ sync_cursor: 'c1', backfill_done: 0 }), { maxPages: 1 });

    expect(second.mode).toBe('backfill');
    expect(dropbox.listFolderContinue).toHaveBeenCalledWith(db, { cursor: 'c1' });  // API: cursor
    expect(domainEvents.emit).not.toHaveBeenCalled();                                // policy: backfill_done
  });

  test('backfill_done flips ONLY when a page reports has_more = false', async () => {
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderPage.mockResolvedValue(page([file('/a/1.pdf')], 'c1', false));

    const out = await sync.syncRoot(db, root());

    expect(out.backfill_completed).toBe(true);
    expect(db.find('last_sync_at = NOW()').sql).toContain('backfill_done = 1');
  });

  test('an EMPTY root does NOT graduate — its first real walk must be a backfill', async () => {
    const db = makeDb({ roots: [root({ id: 5 })] });
    dropbox.listFolderPage.mockRejectedValue(dbxError(409, 'path/not_found/...'));

    await sync.syncRoot(db, root({ id: 5 }));
    expect(db.find('last_sync_at = NOW()').sql).not.toContain('backfill_done = 1');
  });

  test('D4: both listing calls reach the provider through the seam with the caller\'s credential', async () => {
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderPage.mockResolvedValue(page([file('/a/1.pdf')], 'c1', true));
    await sync.syncRoot(db, root(), { maxPages: 1, credentialId: 8 });
    expect(dropbox.listFolderPage).toHaveBeenLastCalledWith(db, { path: root().path, recursive: true, limit: 2000, credentialId: 8 });
    dropbox.listFolderContinue.mockResolvedValue(page([file('/a/2.pdf')], 'c2', false));
    await sync.syncRoot(db, root({ sync_cursor: 'c1', backfill_done: 0 }), { maxPages: 1, credentialId: 8 });
    expect(dropbox.listFolderContinue).toHaveBeenLastCalledWith(db, { cursor: 'c1', credentialId: 8 });
  });

  test('present cursor → incremental: continue, per-row write, EMISSIONS ON', async () => {
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderContinue.mockResolvedValue(page([file('/a/1.pdf')], 'c2', false));

    const out = await sync.syncRoot(db, root({ sync_cursor: 'c1', backfill_done: 1 }));

    expect(out.mode).toBe('incremental');
    expect(dropbox.listFolderContinue).toHaveBeenCalledWith(db, { cursor: 'c1' });
    expect(dropbox.listFolderPage).not.toHaveBeenCalled();
    expect(emittedTypes()).toEqual(['document.created']);
    expect(domainEvents.emit.mock.calls[0][2].source).toBe('system');
  });

  test('incremental re-processing of a known, unchanged file emits nothing', async () => {
    // Resumption after a crash re-reads a page. Silence is what makes that safe.
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderContinue.mockResolvedValue(page([file('/a/1.pdf')], 'c2', false));
    await sync.syncRoot(db, root({ sync_cursor: 'c1', backfill_done: 1 }));
    domainEvents.emit.mockClear();

    dropbox.listFolderContinue.mockResolvedValue(page([file('/a/1.pdf')], 'c3', false));
    await sync.syncRoot(db, root({ sync_cursor: 'c2', backfill_done: 1 }));

    expect(domainEvents.emit).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────
// Empty root
// ─────────────────────────────────────────────────────────────

describe('syncRoot — path/not_found on a root is an EMPTY ROOT', () => {
  test('stamps last_sync_at, clears the claim, records no error', async () => {
    // Three of the seven seeded roots ("Unsorted …") are created lazily by
    // the upload / e-sign / forms ladders and do not exist yet.
    const db = makeDb({ roots: [root({ id: 5 })] });
    dropbox.listFolderPage.mockRejectedValue(dbxError(409, 'path/not_found/...'));

    const out = await sync.syncRoot(db, root({ id: 5 }));

    expect(out.mode).toBe('empty_root');
    expect(out.error).toBeUndefined();
    // B1 (SYNC-1c): an empty root is a trivially COMPLETED walk and must say
    // so. Two live roots ("Unsorted …") are permanently empty; without this
    // key the promotion gate read them as incomplete on EVERY tick and
    // pending deletes could never promote — SYNC-1's second half dead on
    // arrival, silently.
    expect(out.stop).toBe('complete');
    const write = db.find('last_sync_at = NOW()');
    expect(write.sql).toContain('last_error = NULL');
    expect(write.sql).toContain('syncing_since = NULL');
    expect(alert).not.toHaveBeenCalled();
  });

  test('the cursor stays NULL, so the root really backfills once it exists', async () => {
    const db = makeDb({ roots: [root({ id: 5 })] });
    dropbox.listFolderPage.mockRejectedValue(dbxError(409, 'path/not_found/...'));
    await sync.syncRoot(db, root({ id: 5 }));
    expect(db.all('SET sync_cursor = ?').length).toBe(0);
  });

  test('path/not_found on a CONTINUE is NOT swallowed as an empty root', async () => {
    // Mid-walk it means something else entirely and must surface.
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderContinue.mockRejectedValue(dbxError(409, 'path/not_found/...'));

    const out = await sync.syncRoot(db, root({ sync_cursor: 'c1', backfill_done: 1 }));
    expect(out.error).toBeTruthy();
    expect(out.mode).toBe('incremental');
  });
});

// ─────────────────────────────────────────────────────────────
// Cursor persistence / resumption
// ─────────────────────────────────────────────────────────────

describe('syncRoot — the cursor is persisted per page', () => {
  test('a crash BETWEEN pages leaves the last completed page persisted', async () => {
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderPage.mockResolvedValue(page([file('/a/1.pdf')], 'cur-p1', true));
    dropbox.listFolderContinue.mockRejectedValue(new Error('ECONNRESET'));

    const out = await sync.syncRoot(db, root());

    expect(out.error).toMatch(/ECONNRESET/);
    // Page 1's cursor was written BEFORE page 2 was attempted.
    const writes = db.all('SET sync_cursor = ?');
    expect(writes.length).toBe(1);
    expect(writes[0].params[0]).toBe('cur-p1');
    // Page 1's file is registered — the failure cost nothing already done.
    expect(db.docs.size).toBe(1);
  });

  test('resumption continues from the persisted cursor, re-listing nothing', async () => {
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderContinue.mockResolvedValue(page([file('/a/2.pdf')], 'cur-p2', false));

    await sync.syncRoot(db, root({ sync_cursor: 'cur-p1', backfill_done: 1 }));

    expect(dropbox.listFolderPage).not.toHaveBeenCalled();
    expect(dropbox.listFolderContinue).toHaveBeenCalledWith(db, { cursor: 'cur-p1' });
  });

  test('the page budget stops the walk with the cursor intact (same as a crash)', async () => {
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderPage.mockResolvedValue(page([file('/a/1.pdf')], 'c1', true));
    dropbox.listFolderContinue.mockResolvedValue(page([file('/a/2.pdf')], 'c2', true));

    const out = await sync.syncRoot(db, root(), { maxPages: 2 });

    expect(out.stop).toBe('page_cap');
    expect(out.pages).toBe(2);
    expect(db.all('SET sync_cursor = ?').pop().params[0]).toBe('c2');
  });

  test('an exhausted shared budget stops before fetching a page', async () => {
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderPage.mockResolvedValue(page([], 'c1', true));

    const out = await sync.syncRoot(db, root(), { budget: { pages: 0 } });

    expect(out.stop).toBe('budget');
    expect(dropbox.listFolderPage).not.toHaveBeenCalled();
  });

  test('an expired deadline stops before fetching a page', async () => {
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderPage.mockResolvedValue(page([], 'c1', true));

    const out = await sync.syncRoot(db, root(), { deadline: Date.now() - 1 });

    expect(out.stop).toBe('time_cap');
    expect(dropbox.listFolderPage).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────
// Cursor reset
// ─────────────────────────────────────────────────────────────

describe('syncRoot — 409 reset', () => {
  test('clears the cursor, records the error, alerts, and emits NOTHING', async () => {
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderContinue.mockRejectedValue(
      dbxError(409, 'reset/...', { '.tag': 'reset' }));

    const out = await sync.syncRoot(db, root({ sync_cursor: 'dead-cursor', backfill_done: 1 }));

    expect(out.cursor_reset).toBe(true);
    const write = db.find('SET sync_cursor = NULL');
    // BOTH halves. Clearing only the cursor would re-list the whole subtree
    // with emissions ON — the mode-flip bug, one root at a time.
    expect(write.sql).toContain('backfill_done = 0');
    expect(write.sql).toContain('last_error = ?');
    expect(write.sql).toContain('syncing_since = NULL');
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][1].kind).toBe('documents_sync_cursor_reset');
    expect(domainEvents.emit).not.toHaveBeenCalled();
  });

  test('THE SAFETY PROPERTY: the next run is backfill mode, emissions OFF', async () => {
    // A reset forces a full re-list of up to 121,000 files. Because mode is
    // derived from cursor presence and the reset NULLed the cursor, that
    // re-list runs through the bulk path and cannot storm the trigger engine.
    // If mode were a stored flag this would silently regress.
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderContinue.mockRejectedValue(
      dbxError(409, 'reset/...', { '.tag': 'reset' }));
    await sync.syncRoot(db, root({ sync_cursor: 'dead-cursor', backfill_done: 1 }));

    // The DB now holds sync_cursor = NULL AND backfill_done = 0; that pair is
    // what the next tick reads.
    dropbox.listFolderPage.mockResolvedValue(
      page([file('/a/1.pdf'), file('/a/2.pdf')], 'fresh', false));
    const out2 = await sync.syncRoot(db, root({ sync_cursor: null, backfill_done: 0 }));

    expect(out2.mode).toBe('backfill');
    expect(domainEvents.emit).not.toHaveBeenCalled();
  });

  test('a 409 that is NOT a reset is a plain error, and does not clear the cursor', async () => {
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderContinue.mockRejectedValue(dbxError(409, 'other/problem'));

    const out = await sync.syncRoot(db, root({ sync_cursor: 'c1', backfill_done: 1 }));

    expect(out.cursor_reset).toBeUndefined();
    expect(out.error).toBeTruthy();
    expect(db.all('SET sync_cursor = NULL').length).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────
// Attribution during sync
// ─────────────────────────────────────────────────────────────

describe('syncRoot — inline attribution', () => {
  const cacheRows = [
    { case_id: 'CASEA', folder_external_id: 'id:folderA', path_lower: '/r/  case a' },
    { case_id: 'CASEAB', folder_external_id: 'id:folderAB', path_lower: '/r/  case ab' },
  ];

  test('backfill links silently through bulkLink — no document.linked storm', async () => {
    const db = makeDb({ roots: [root()], cache: cacheRows });
    dropbox.listFolderPage.mockResolvedValue(page([
      file('/r/  case a/1.pdf'),
      file('/r/  case ab/2.pdf'),
      file('/r/  loose/3.pdf'),          // under no case
    ], 'c1', false));

    const out = await sync.syncRoot(db, root());

    expect(out.linked).toBe(2);
    expect(domainEvents.emit).not.toHaveBeenCalled();
    // Correct case per file — the lookalike trap, end to end.
    const linkParams = db.find('INSERT INTO document_links').params;
    const ids = [linkParams[2], linkParams[7]];
    expect(ids.sort()).toEqual(['CASEA', 'CASEAB']);
  });

  test('backfill resolves row ids in ONE lookup per page, not one per file', async () => {
    const db = makeDb({ roots: [root()], cache: cacheRows });
    dropbox.listFolderPage.mockResolvedValue(page(
      Array.from({ length: 40 }, (_, i) => file(`/r/  case a/${i}.pdf`)), 'c1', false));

    await sync.syncRoot(db, root());

    expect(db.all('SELECT id, external_id').length).toBe(1);
    expect(db.all('INSERT INTO document_links').length).toBe(1);
  });

  test('incremental attribution emits document.linked with the case promoted', async () => {
    const db = makeDb({ roots: [root()], cache: cacheRows });
    dropbox.listFolderContinue.mockResolvedValue(
      page([file('/r/  case a/new.pdf')], 'c2', false));

    const out = await sync.syncRoot(db, root({ sync_cursor: 'c1', backfill_done: 1 }));

    expect(out.linked).toBe(1);
    expect(emittedTypes()).toEqual(['document.created', 'document.linked']);
    const linked = domainEvents.emit.mock.calls[1][2];
    expect(linked.case_id).toBe('CASEA');
    expect(linked.source).toBe('system');
  });

  test('a file under no cached case registers but is left unlinked (never guessed)', async () => {
    const db = makeDb({ roots: [root()], cache: cacheRows });
    dropbox.listFolderContinue.mockResolvedValue(
      page([file('/r/  loose/x.pdf')], 'c2', false));

    const out = await sync.syncRoot(db, root({ sync_cursor: 'c1', backfill_done: 1 }));

    expect(out.files).toBe(1);
    expect(out.linked).toBe(0);
    expect(emittedTypes()).toEqual(['document.created']);
  });

  // ── S3.1: MACHINE LINKS TRACK THE FILESYSTEM ──────────────────────────
  //
  // Every link the ENGINE writes carries relation='path' and a NULL
  // created_by. That pair is the ONLY thing that lets the reconciler tell an
  // engine link from a person's, so if any write site stops stamping it, the
  // reconciler silently stops retracting stale links for those documents —
  // and the related view starts amplifying them. Hence one test per site.

  test('BACKFILL bulkLink stamps relation=path with no created_by', async () => {
    const db = makeDb({ roots: [root()], cache: cacheRows });
    dropbox.listFolderPage.mockResolvedValue(
      page([file('/r/  case a/1.pdf')], 'c1', false));

    await sync.syncRoot(db, root());

    // (document_id, link_type, link_id, relation, created_by)
    const p = db.find('INSERT INTO document_links').params;
    expect(p[3]).toBe('path');
    expect(p[4]).toBeNull();
  });

  test('INCREMENTAL link() stamps relation=path', async () => {
    const db = makeDb({ roots: [root()], cache: cacheRows });
    dropbox.listFolderContinue.mockResolvedValue(
      page([file('/r/  case a/new.pdf')], 'c2', false));

    await sync.syncRoot(db, root({ sync_cursor: 'c1', backfill_done: 1 }));

    const p = db.find('INSERT INTO document_links').params;
    expect(p[3]).toBe('path');
    expect(p[4]).toBeNull();
    // And it rides into the envelope, so a rule author can see it.
    const linked = domainEvents.emit.mock.calls.find(c => c[1] === 'document.linked')[2];
    expect(linked.extra.relation).toBe('path');
  });
});

// ─────────────────────────────────────────────────────────────
// S3.1 — move reconciliation
//
// A file dragged from case A's folder into case B's arrives as a plain update
// with a new path_lower. Without reconciliation A keeps asserting ownership
// forever, and the related view then shows the document on case A AND on every
// contact related to A — badged, and indistinguishable from a correct row. A
// confident wrong answer, which is why this ships alongside the view.
// ─────────────────────────────────────────────────────────────

describe('syncRoot — move reconciliation (incremental only)', () => {
  const cacheRows = [
    { case_id: 'CASEA', folder_external_id: 'id:fA', path_lower: '/r/  case a' },
    { case_id: 'CASEB', folder_external_id: 'id:fB', path_lower: '/r/  case b' },
  ];

  /** A doc already registered under case A, as the delta will find it. */
  const priorDocs = () => new Map([['id:/r/  case a/f.pdf', {
    id: 7, source: 'dropbox', external_id: 'id:/r/  case a/f.pdf',
    name: 'f.pdf', path: '/r/  case a/f.pdf', path_lower: '/r/  case a/f.pdf',
    path_hash: 'h', ext: 'pdf', mime: null, size: 100, content_hash: 'c'.repeat(64),
    rev: 'rev1', server_modified: '2026-08-01 10:00:00', status: 'active',
    title: null, doc_type: null, tags: null, ai_meta: null, shared_link: null,
  }]]);

  /** The same file, re-reported by Dropbox at its NEW path under case B. */
  const moved = () => file('/r/  case b/f.pdf', {
    id: 'id:/r/  case a/f.pdf',           // move-STABLE id — the whole design
    name: 'f.pdf',
  });

  test('a MOVE between case folders retracts the old path-link and adds the new', async () => {
    const db = makeDb({ roots: [root()], cache: cacheRows, docs: priorDocs() });
    db.pathLinksDropped = 1;
    dropbox.listFolderContinue.mockResolvedValue(page([moved()], 'c2', false));

    const out = await sync.syncRoot(db, root({ sync_cursor: 'c1', backfill_done: 1 }));

    const del = db.find('DELETE FROM document_links');
    expect(del).toBeDefined();
    // Keep CASEB (the new match), drop everything else the engine wrote.
    expect(del.params).toEqual([7, 'path', 'CASEB']);
    expect(out.unlinked).toBe(1);

    const ins = db.find('INSERT INTO document_links');
    expect(ins.params[2]).toBe('CASEB');
    expect(ins.params[3]).toBe('path');
  });

  test('the move INTO case B fires document.linked for B — the correct signal', async () => {
    const db = makeDb({ roots: [root()], cache: cacheRows, docs: priorDocs() });
    db.pathLinksDropped = 1;
    dropbox.listFolderContinue.mockResolvedValue(page([moved()], 'c2', false));

    await sync.syncRoot(db, root({ sync_cursor: 'c1', backfill_done: 1 }));

    const linked = domainEvents.emit.mock.calls.filter(c => c[1] === 'document.linked');
    expect(linked.length).toBe(1);
    expect(linked[0][2].case_id).toBe('CASEB');
    // And NOTHING announces the retraction: there is no document.unlinked
    // event type, and eventRegistryCoverage exists to keep it that way.
    expect(emittedTypes()).not.toContain('document.unlinked');
  });

  test('MANUAL links survive: the DELETE cannot reach them, by construction', async () => {
    const db = makeDb({ roots: [root()], cache: cacheRows, docs: priorDocs() });
    dropbox.listFolderContinue.mockResolvedValue(page([moved()], 'c2', false));

    await sync.syncRoot(db, root({ sync_cursor: 'c1', backfill_done: 1 }));

    // Not "the test fixture happened to keep them" — the STATEMENT excludes
    // them. A relation the engine did not write, or any created_by at all.
    const del = db.find('DELETE FROM document_links').sql;
    expect(del).toContain('AND relation = ?');
    expect(del).toContain('AND created_by IS NULL');
    expect(del).toContain("AND link_type = 'case'");
  });

  test('a file moved OUT of every case folder loses all its path-links', async () => {
    const db = makeDb({ roots: [root()], cache: cacheRows, docs: priorDocs() });
    db.pathLinksDropped = 1;
    dropbox.listFolderContinue.mockResolvedValue(page([
      file('/r/  loose/f.pdf', { id: 'id:/r/  case a/f.pdf', name: 'f.pdf' }),
    ], 'c2', false));

    const out = await sync.syncRoot(db, root({ sync_cursor: 'c1', backfill_done: 1 }));

    const del = db.find('DELETE FROM document_links');
    expect(del.params).toEqual([7, 'path']);      // no keep clause at all
    expect(del.sql).not.toContain('link_id <>');
    expect(out.unlinked).toBe(1);
    expect(db.find('INSERT INTO document_links')).toBeUndefined();
  });

  test('a move WITHIN the same case reconciles but drops nothing and re-links nothing new', async () => {
    const db = makeDb({ roots: [root()], cache: cacheRows, docs: priorDocs() });
    dropbox.listFolderContinue.mockResolvedValue(page([
      file('/r/  case a/sub/f.pdf', { id: 'id:/r/  case a/f.pdf', name: 'f.pdf' }),
    ], 'c2', false));

    const out = await sync.syncRoot(db, root({ sync_cursor: 'c1', backfill_done: 1 }));

    // The keep clause names CASEA, so the existing correct link is untouched:
    // the DELETE runs and matches nothing. `unlinked` is absent rather than 0
    // — the stats blob omits it when nothing was retracted, so a non-zero
    // value stands out in job_results instead of blending into a wall of 0s.
    expect(db.find('DELETE FROM document_links').params).toEqual([7, 'path', 'CASEA']);
    expect(out.unlinked).toBeUndefined();
  });

  test('an UNMOVED file costs no DELETE at all', async () => {
    // The gate is changes.path_lower, not "run it every time". A re-walk of a
    // quiet tree must not be a DELETE per row.
    const db = makeDb({ roots: [root()], cache: cacheRows, docs: priorDocs() });
    dropbox.listFolderContinue.mockResolvedValue(page([
      file('/r/  case a/f.pdf', { id: 'id:/r/  case a/f.pdf', name: 'f.pdf' }),
    ], 'c2', false));

    const out = await sync.syncRoot(db, root({ sync_cursor: 'c1', backfill_done: 1 }));

    expect(db.find('DELETE FROM document_links')).toBeUndefined();
    expect(out.unlinked).toBeUndefined();
  });

  test('a NEW file never reconciles — there is no history to be stale', async () => {
    const db = makeDb({ roots: [root()], cache: cacheRows });
    dropbox.listFolderContinue.mockResolvedValue(
      page([file('/r/  case a/brand-new.pdf')], 'c2', false));

    await sync.syncRoot(db, root({ sync_cursor: 'c1', backfill_done: 1 }));
    expect(db.find('DELETE FROM document_links')).toBeUndefined();
  });

  test('BACKFILL never reconciles — it is a first walk', async () => {
    // And it must not: the bulk path has no prior row to diff against, and a
    // DELETE per row across ~150k files is the storm emit:false exists to stop.
    const db = makeDb({ roots: [root()], cache: cacheRows, docs: priorDocs() });
    dropbox.listFolderPage.mockResolvedValue(page([moved()], 'c1', false));

    await sync.syncRoot(db, root());        // backfill_done 0

    expect(db.find('DELETE FROM document_links')).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────
// Folders and deletes
// ─────────────────────────────────────────────────────────────

describe('syncRoot — folder entries', () => {
  test('folders are NOT registered as documents', async () => {
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderPage.mockResolvedValue(page([
      folder('/r/  case a', 'id:folderA'),
      file('/r/  case a/1.pdf'),
    ], 'c1', false));

    const out = await sync.syncRoot(db, root());

    expect(out.files).toBe(1);
    expect(db.docs.size).toBe(1);
    expect([...db.docs.keys()]).toEqual(['id:/r/  case a/1.pdf']);
  });

  test('a MOVED case folder heals the cache with no extra API call', async () => {
    // Dropbox ids survive move and rename, so the delta feed itself tells us
    // where the folder went. Without this, every file under the new path
    // would go unattributed until the next cache refresh.
    const db = makeDb({
      roots: [root()],
      cache: [{ case_id: 'CASEA', folder_external_id: 'id:folderA', path_lower: '/r/  active/  case a' }],
    });
    dropbox.listFolderPage.mockResolvedValue(page([
      folder('/r/  closed/  case a', 'id:folderA'),
      file('/r/  closed/  case a/1.pdf'),
    ], 'c1', false));

    const out = await sync.syncRoot(db, root());

    const heal = db.find('UPDATE entity_folders');   // setPaths: [pathLower, pathDisplay, kind, id, source]
    expect(heal.params[0]).toBe('/r/  closed/  case a');
    expect(heal.params.slice(2)).toEqual(['case', 'CASEA', 'dropbox']);
    expect(db.sqls().some(s => /case_folder_cache/.test(s))).toBe(false);
    expect(out.folder_heals).toBe(1);
    // And the heal applies WITHIN the same page: the file attributes.
    expect(out.linked).toBe(1);
    expect(dropbox.getSharedLinkMetadata).not.toHaveBeenCalled();
  });

  test('an unchanged or unknown folder writes nothing', async () => {
    const db = makeDb({
      roots: [root()],
      cache: [{ case_id: 'CASEA', folder_external_id: 'id:folderA', path_lower: '/r/  case a' }],
    });
    dropbox.listFolderPage.mockResolvedValue(page([
      folder('/r/  case a', 'id:folderA'),      // same path
      folder('/r/  whatever', 'id:unknown'),    // not a case folder
    ], 'c1', false));

    const out = await sync.syncRoot(db, root());
    expect(out.folder_heals).toBe(0);
    expect(db.all('UPDATE entity_folders').length).toBe(0);
  });
});

describe('syncRoot — deleted entries', () => {
  test('routes each delete through markDeletedByPath (prefix cascade included)', async () => {
    const db = makeDb({ roots: [root()], deletedRows: 4 });
    dropbox.listFolderContinue.mockResolvedValue(
      page([deleted('/r/  case a/gone.pdf'), deleted('/r/  case a/  subfolder')], 'c2', false));

    const out = await sync.syncRoot(db, root({ sync_cursor: 'c1', backfill_done: 1 }));

    // SYNC-1: a delta delete STAMPS pending_delete_at — status is untouched
    // here, so a rename whose re-adds land in a later page (or tick) never
    // empties a case page. Two statements per entry: exact path_hash arm and
    // the LIKE prefix arm that makes a folder delete cascade — Dropbox sends
    // ONE entry for the folder and none for its contents.
    const updates = db.all('UPDATE documents SET pending_delete_at = NOW()');
    expect(updates.length).toBe(4);
    expect(updates.filter((u) => u.sql.includes('path_hash = ?')).length).toBe(2);
    expect(updates.filter((u) => u.sql.includes('path_lower LIKE ?')).length).toBe(2);
    expect(db.all("UPDATE documents SET status = 'deleted'").length).toBe(0);
    // `deleted` in stats = rows stamped this pass (per-entry via the stub).
    expect(out.deleted).toBe(8);
    // Deletes deliberately emit nothing (S1 decision, unchanged in S2/SYNC-1).
    expect(emittedTypes()).not.toContain('document.updated');
  });
});

// ─────────────────────────────────────────────────────────────
// syncAll
// ─────────────────────────────────────────────────────────────

describe('syncAll', () => {
  test('orders never-synced roots first, then oldest-synced', async () => {
    const db = makeDb({ roots: [root()] });
    dropbox.listFolderPage.mockResolvedValue(page([], 'c1', false));
    await sync.syncAll(db);
    expect(db.find('FROM document_sync_roots').sql)
      .toContain('ORDER BY (last_sync_at IS NULL) DESC, last_sync_at ASC');
  });

  test('the page budget is SHARED, so one huge root cannot starve the rest', async () => {
    // Closed Cases alone is ~121k files. A per-root budget would let it
    // consume its full allowance every tick forever.
    const roots = [root({ id: 1 }), root({ id: 2, path: '/r2' })];
    const db = makeDb({ roots });
    // Page 1 of a root goes through list_folder; every page after it goes
    // through continue. Both must be scripted or the walk dies on page 2.
    dropbox.listFolderPage.mockResolvedValue(page([], 'c', true));       // never finishes
    dropbox.listFolderContinue.mockResolvedValue(page([], 'c', true));   // ditto

    const out = await sync.syncAll(db, { maxPages: 3 });

    expect(out.pages_used).toBe(3);
    // Root 1 ate the budget; root 2 was reached but had nothing left to spend.
    expect(out.roots[0].pages).toBe(3);
    expect(out.roots.length).toBeLessThanOrEqual(2);
    if (out.roots[1]) expect(out.roots[1].pages).toBe(0);
  });

  test('loads the case cache ONCE and hands it to every root', async () => {
    const db = makeDb({ roots: [root({ id: 1 }), root({ id: 2, path: '/r2' })] });
    dropbox.listFolderPage.mockResolvedValue(page([], 'c', false));

    await sync.syncAll(db);

    expect(db.all('FROM entity_folders').length).toBe(1);   // D3b-2: the loader reads the binding
  });

  test('one failing root does not abort the others, and the failure alerts', async () => {
    const db = makeDb({ roots: [root({ id: 1 }), root({ id: 2, path: '/r2' })] });
    dropbox.listFolderPage
      .mockRejectedValueOnce(new Error('subtree exploded'))
      .mockResolvedValue(page([], 'c', false));

    const out = await sync.syncAll(db);

    expect(out.roots[0].error).toMatch(/subtree exploded/);
    expect(out.roots[1].error).toBeUndefined();
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][1].kind).toBe('documents_sync_root_error');
    // A plain Error is NOT transient, so this still pages.
    expect(alert.mock.calls[0][1].severity).toBe('error');
  });

  // ── Alert severity: a self-healing blip is not a page ──────────────────
  //
  // system_alerts 153 (2026-09-28): root 4 died on list_folder/continue with
  // our own 30s abort and synced clean on the next tick 10 minutes later —
  // and emailed IT at severity 'error' in between. The tick runs every 10
  // minutes and the dropbox client now retries transient failures in-call,
  // so a transient failure on a root whose last_error was CLEAR is expected
  // to be gone before anyone reads the mail.
  //
  // 'warning' still records the alert (and rides a digest someone else
  // triggers); it just doesn't trigger an email on its own, because
  // alert_email_min_severity defaults to 'error'.

  test('a FIRST transient failure warns instead of paging', async () => {
    const db = makeDb({ roots: [root({ id: 4, path: '/  Law Office/   ActiveCases', last_error: null })] });
    const timeout = Object.assign(
      new Error('dropbox: request to /2/files/list_folder/continue timed out after 60000ms'),
      { transient: true, code: 'ETIMEDOUT' },
    );
    dropbox.listFolderPage.mockRejectedValue(timeout);

    await sync.syncAll(db);

    expect(alert).toHaveBeenCalledTimes(1);
    const a = alert.mock.calls[0][1];
    expect(a.severity).toBe('warning');
    expect(a.group_key).toBe('documents_sync_root_transient');
  });

  test('the SAME transient failure a second tick running does page', async () => {
    // last_error is cleared on every success, so a value still sitting there
    // when this tick claims the root means the previous tick failed too.
    const db = makeDb({ roots: [root({ id: 4, last_error: 'timed out after 60000ms' })] });
    dropbox.listFolderPage.mockRejectedValue(
      Object.assign(new Error('timed out after 60000ms'), { transient: true }),
    );

    await sync.syncAll(db);

    expect(alert).toHaveBeenCalledTimes(1);
    const a = alert.mock.calls[0][1];
    expect(a.severity).toBe('error');
    expect(a.group_key).toBe('documents_sync_root_error');
    expect(a.context.roots[0].repeat).toBe(true);
  });

  test('a hard failure alongside a transient one pages once, carrying both', async () => {
    const db = makeDb({ roots: [root({ id: 1 }), root({ id: 2, path: '/r2' })] });
    dropbox.listFolderPage
      .mockRejectedValueOnce(Object.assign(new Error('nope'), { status: 400 }))
      .mockRejectedValueOnce(Object.assign(new Error('blip'), { transient: true }));

    await sync.syncAll(db);

    expect(alert).toHaveBeenCalledTimes(1);
    const a = alert.mock.calls[0][1];
    expect(a.severity).toBe('error');
    expect(a.context.roots).toHaveLength(1);          // the hard one
    expect(a.context.transient_roots).toHaveLength(1); // folded in, not dropped
    expect(a.message).toMatch(/blip/);
  });
});

// ─────────────────────────────────────────────────────────────
// attributeUnlinked — the reconcile sweep
// ─────────────────────────────────────────────────────────────

describe('attributeUnlinked', () => {
  const cacheRows = [{ case_id: 'CASEA', folder_external_id: 'id:fA', path_lower: '/r/  case a' }];

  test('anti-joins active documents with no case link and links the matches SILENTLY', async () => {
    // The first run after a backfill links six figures of rows. Emitting per
    // row here would be exactly the storm emit:false exists to prevent.
    const db = makeDb({
      cache: cacheRows,
      unlinked: [
        { id: 7,  path_lower: '/r/  case a/1.pdf' },
        { id: 8,  path_lower: '/r/  loose/2.pdf' },
      ],
    });

    const out = await sync.attributeUnlinked(db);

    expect(out).toMatchObject({ scanned: 2, linked: 1 });
    const q = db.find('SELECT d.id, d.path_lower').sql;
    expect(q).toContain("LEFT JOIN document_links dl ON dl.document_id = d.id AND dl.link_type = 'case'");
    expect(q).toContain('dl.id IS NULL');
    expect(q).toContain("d.status = 'active'");
    expect(domainEvents.emit).not.toHaveBeenCalled();
  });

  // ── S3.1: the anti-join targets PATH-links, not case links ────────────
  //
  // It used to mean "has no case link at all", which under the hygiene rule is
  // wrong in exactly one direction: a document a staffer manually filed under
  // case A, sitting in case B's Dropbox folder, looked attributed and was
  // skipped forever — so it never gained B's path-link and never showed up in
  // B's documents. The manual link says where a PERSON filed it; the path-link
  // says where the FILE is. Both are true at once, and the sweep owns only the
  // second.

  test('the anti-join is keyed on relation=path, not on any case link', async () => {
    const db = makeDb({ cache: cacheRows, unlinked: [] });
    await sync.attributeUnlinked(db);

    const q = db.find('SELECT d.id, d.path_lower');
    expect(q.sql).toContain("dl.link_type = 'case'");
    expect(q.sql).toContain('AND dl.relation = ?');
    expect(q.params[0]).toBe('path');
    expect(q.sql).toContain('dl.id IS NULL');
  });

  test('a document holding ONLY a manual link still gains its path-link', async () => {
    // The behaviour change the retarget exists for. The stub's anti-join
    // returns it because it has no PATH-link — the manual one is invisible to
    // this query, which is the point.
    const db = makeDb({
      cache: cacheRows,
      unlinked: [{ id: 7, path_lower: '/r/  case a/filed-by-hand.pdf' }],
    });

    const out = await sync.attributeUnlinked(db);

    expect(out).toMatchObject({ scanned: 1, linked: 1 });
    const p = db.find('INSERT INTO document_links').params;
    expect(p[2]).toBe('CASEA');
    expect(p[3]).toBe('path');
    expect(p[4]).toBeNull();
  });

  test('the sweep ONLY ADDS — it never deletes, and never reconciles a move', async () => {
    // Re-deciding a move here would mean judging it from a slower, staler
    // cache than the delta feed that already handled it. The incremental path
    // owns retraction; this one owns filling gaps.
    const db = makeDb({
      cache: cacheRows,
      unlinked: [{ id: 7, path_lower: '/r/  case a/1.pdf' }],
    });
    await sync.attributeUnlinked(db);
    expect(db.all('DELETE FROM document_links').length).toBe(0);
  });

  test('the watermark mechanics are UNCHANGED by the retarget', async () => {
    const db = makeDb({
      cache: cacheRows, unlinked: [],
      settings: { [sync.SWEEP_WATERMARK_KEY]: '4848' },
    });
    await sync.attributeUnlinked(db);
    const q = db.find('SELECT d.id, d.path_lower');
    expect(q.sql).toContain('AND d.id > ?');
    expect(q.sql).toContain('ORDER BY d.id');
    expect(q.params[q.params.length - 1]).toBe(4848);
  });

  test('an empty cache short-circuits before scanning documents', async () => {
    const db = makeDb({ cache: [], unlinked: [{ id: 7, path_lower: '/r/  case a/1.pdf' }] });
    const out = await sync.attributeUnlinked(db);
    expect(out).toMatchObject({ scanned: 0, linked: 0 });
    expect(db.all('SELECT d.id, d.path_lower').length).toBe(0);
  });

  test('nothing to link writes no link rows', async () => {
    const db = makeDb({ cache: cacheRows, unlinked: [{ id: 8, path_lower: '/r/  loose/2.pdf' }] });
    await sync.attributeUnlinked(db);
    expect(db.all('INSERT INTO document_links').length).toBe(0);
  });

  test('limit is clamped and inlined as a validated integer', async () => {
    const db = makeDb({ cache: cacheRows, unlinked: [] });
    await sync.attributeUnlinked(db, { limit: 999999 });
    expect(db.find('SELECT d.id, d.path_lower').sql).toContain('LIMIT 50000');

    const db2 = makeDb({ cache: cacheRows, unlinked: [] });
    await sync.attributeUnlinked(db2, { limit: 'DROP TABLE documents' });
    expect(db2.find('SELECT d.id, d.path_lower').sql).toContain('LIMIT 5000');
  });

  // ── THE STARVATION BUG ───────────────────────────────────────────────
  // First production run: scanned 5000, linked 152. The other 4,848 match no
  // case and never will (Unsorted roots, loose firm files). With no advancing
  // key the next run returns the same head, so the sweep re-tests those 4,848
  // forever and never reaches row 60,000. These tests are the regression.

  test('the scan ADVANCES: ordered by id, windowed above a watermark', async () => {
    const db = makeDb({ cache: cacheRows, unlinked: [], settings: {} });
    await sync.attributeUnlinked(db);

    const q = db.find('SELECT d.id, d.path_lower');
    expect(q.sql).toContain('AND d.id > ?');
    expect(q.sql).toContain('ORDER BY d.id');
  });

  test('a FULL page advances the watermark to the last id scanned', async () => {
    // Nothing matched — and that must STILL move the window forward, which is
    // the entire fix. A run that links nothing but re-tests the same rows is
    // the starvation.
    const unlinked = Array.from({ length: 3 }, (_, i) =>
      ({ id: 100 + i, path_lower: `/r/  loose/${i}.pdf` }));
    const db = makeDb({ cache: cacheRows, unlinked, settings: {} });

    const out = await sync.attributeUnlinked(db, { limit: 3 });

    expect(out.linked).toBe(0);
    expect(out.wrapped).toBe(false);
    expect(out.next_id).toBe(102);
    expect(db.find('INSERT INTO app_settings').params).toEqual([sync.SWEEP_WATERMARK_KEY, '102']);
  });

  test('the NEXT run resumes above the watermark instead of re-reading the head', async () => {
    const db = makeDb({
      cache: cacheRows, unlinked: [],
      settings: { [sync.SWEEP_WATERMARK_KEY]: '4848' },
    });
    await sync.attributeUnlinked(db);
    // S3.1: the anti-join binds the path relation ahead of the watermark, so
    // the constant has ONE definition (documentService.RELATION_PATH) rather
    // than a second copy inlined in this query's text.
    expect(db.find('SELECT d.id, d.path_lower').params).toEqual(['path', 4848]);
  });

  test('a SHORT page means end-of-table: wrap to 0 and start a fresh lap', async () => {
    // The cache keeps growing, so re-testing a row that matched nothing on
    // lap 1 is the point — it may match on lap 3.
    const db = makeDb({
      cache: cacheRows,
      unlinked: [{ id: 900, path_lower: '/r/  case a/x.pdf' }],
      settings: { [sync.SWEEP_WATERMARK_KEY]: '800' },
    });

    const out = await sync.attributeUnlinked(db, { limit: 5000 });

    expect(out).toMatchObject({ from_id: 800, wrapped: true, next_id: 0, linked: 1 });
    expect(db.find('INSERT INTO app_settings').params[1]).toBe('0');
  });

  test('a missing or garbage watermark starts at 0 rather than throwing', async () => {
    // It is a position HINT, never a correctness dependency: losing it
    // re-walks the table, which is merely slower.
    for (const v of [undefined, '', 'nonsense', '-5']) {
      const settings = v === undefined ? {} : { [sync.SWEEP_WATERMARK_KEY]: v };
      const db = makeDb({ cache: cacheRows, unlinked: [], settings });
      await sync.attributeUnlinked(db);
      expect(db.find('SELECT d.id, d.path_lower').params).toEqual(['path', 0]);
    }
  });

  test('watermark:false disables both the read and the write', async () => {
    const db = makeDb({ cache: cacheRows, unlinked: [], settings: {} });
    await sync.attributeUnlinked(db, { watermark: false });
    expect(db.all('INSERT INTO app_settings').length).toBe(0);
    expect(db.find('SELECT d.id, d.path_lower').params).toEqual(['path', 0]);
  });
});

// ─────────────────────────────────────────────────────────────
// refreshCaseFolderCache
// ─────────────────────────────────────────────────────────────

describe('refreshCaseFolderCache', () => {
  function cacheDb(caseRows, roots = [root({ path: '/  law office/   cases/  active cases' })]) {
    const db = makeDb({ roots });
    db.caseRows = caseRows;
    return db;
  }

  test('resolves the binding\'s link and writes path + dropbox id back onto the SAME row, clearing resolve_error (D3d-2: entity_folders is the record; no case_folder_cache)', async () => {
    const db = cacheDb([{ case_id: 'CASEA', case_dropbox: 'https://db.com/scl/fo/a' }]);
    dropbox.getSharedLinkMetadata.mockResolvedValue({
      '.tag': 'folder', id: 'id:fA',
      path_lower: '/  law office/   cases/  active cases/  case a',
      path_display: '/  Law Office/   Cases/  Active Cases/  Case A',
    });

    const out = await sync.refreshCaseFolderCache(db);

    expect(out).toMatchObject({ resolved: 1, failed: 0, out_of_root: [] });
    const up = db.find('INSERT INTO entity_folders');   // setResolved: [kind, id, source, externalId, pathLower, pathDisplay, humanLink]
    expect(up.sql).toContain('resolve_error = NULL');
    expect(up.params).toEqual([
      'case', 'CASEA', 'dropbox', 'id:fA',
      '/  law office/   cases/  active cases/  case a',
      '/  Law Office/   Cases/  Active Cases/  Case A',
      'https://db.com/scl/fo/a',
    ]);
    expect(db.sqls().some(s => /case_folder_cache|FROM cases/.test(s))).toBe(false);
  });

  test('D4: the link is resolved through the seam with the caller\'s credential, and with none when none is given', async () => {
    dropbox.getSharedLinkMetadata.mockResolvedValue({ '.tag': 'folder', id: 'id:fA', path_lower: '/x', path_display: '/X' });
    const db = cacheDb([{ case_id: 'CASEA', case_dropbox: 'https://db.com/scl/fo/a' }]);
    await sync.refreshCaseFolderCache(db, { credentialId: 8 });
    expect(dropbox.getSharedLinkMetadata).toHaveBeenLastCalledWith(db, { url: 'https://db.com/scl/fo/a', credentialId: 8 });
    await sync.refreshCaseFolderCache(db);
    expect(dropbox.getSharedLinkMetadata).toHaveBeenLastCalledWith(db, { url: 'https://db.com/scl/fo/a' });
  });

  test('oldest-first, never-resolved first — the candidates ARE the binding rows, ordered by their resolved_at', async () => {
    const db = cacheDb([]);
    await sync.refreshCaseFolderCache(db);
    const sql = db.find('FROM entity_folders f').sql;
    expect(sql).toMatch(/^SELECT f\.entity_id AS case_id, f\.human_link AS link FROM entity_folders f WHERE f\.entity_kind = 'case' AND f\.source = 'dropbox' AND f\.human_link IS NOT NULL AND f\.human_link <> ''/);
    expect(sql).not.toMatch(/case_folder_cache|FROM cases/);
    expect(sql).toContain('ORDER BY (f.resolved_at IS NULL) DESC, f.resolved_at ASC');
  });

  test('a FAILED resolution records the error and LEAVES THE PRIOR PATH INTACT', async () => {
    // A revoked or rate-limited link must not blank a path that worked
    // yesterday and silently unfile every future document for that case.
    const db = cacheDb([{ case_id: 'CASEA', case_dropbox: 'https://db.com/scl/fo/a' }]);
    dropbox.getSharedLinkMetadata.mockRejectedValue(new Error('shared_link_not_found'));

    const out = await sync.refreshCaseFolderCache(db);

    expect(out).toMatchObject({ resolved: 0, failed: 1 });
    const write = db.find('INSERT INTO entity_folders');   // setError: [kind, id, source, humanLink, error]
    expect(write.sql).not.toMatch(/path_lower\s*=/);
    expect(write.params[4]).toMatch(/shared_link_not_found/);
    expect(out.failures[0].case_id).toBe('CASEA');
  });

  test('resolve_error is clamped to the VARCHAR(255) column (no strict mode here)', async () => {
    const db = cacheDb([{ case_id: 'CASEA', case_dropbox: 'https://db.com/scl/fo/a' }]);
    dropbox.getSharedLinkMetadata.mockRejectedValue(new Error('E'.repeat(900)));

    await sync.refreshCaseFolderCache(db);
    expect(db.find('INSERT INTO entity_folders').params[4].length).toBe(255);
  });

  test('a link resolving without a path_lower counts as failed, not resolved', async () => {
    const db = cacheDb([{ case_id: 'CASEA', case_dropbox: 'https://db.com/scl/fo/a' }]);
    dropbox.getSharedLinkMetadata.mockResolvedValue({ '.tag': 'folder', id: 'id:fA' });

    const out = await sync.refreshCaseFolderCache(db);
    expect(out).toMatchObject({ resolved: 0, failed: 1 });
  });

  test('OUT_OF_ROOT: a case folder under no enabled root is reported', async () => {
    // Those cases have a Dropbox folder the engine will never walk, so their
    // documents would never register — invisible without this report.
    const db = cacheDb([
      { case_id: 'INROOT',  case_dropbox: 'https://db.com/scl/fo/a' },
      { case_id: 'OUTSIDE', case_dropbox: 'https://db.com/scl/fo/b' },
    ]);
    dropbox.getSharedLinkMetadata
      .mockResolvedValueOnce({ id: 'id:a', path_lower: '/  law office/   cases/  active cases/  a', path_display: 'A' })
      .mockResolvedValueOnce({ id: 'id:b', path_lower: '/  personal/  strays/  b', path_display: 'B' });

    const out = await sync.refreshCaseFolderCache(db);

    expect(out.resolved).toBe(2);
    expect(out.out_of_root).toEqual(['OUTSIDE']);
  });

  test('out_of_root is boundary-safe — a lookalike sibling root does not count as inside', async () => {
    const db = cacheDb([{ case_id: 'X', case_dropbox: 'https://db.com/scl/fo/x' }],
      [root({ path: '/r/  active' })]);
    dropbox.getSharedLinkMetadata.mockResolvedValue({
      id: 'id:x', path_lower: '/r/  activex/  case', path_display: 'X',
    });

    const out = await sync.refreshCaseFolderCache(db);
    expect(out.out_of_root).toEqual(['X']);
  });

  test('the WALL-CLOCK bound stops mid-batch, before the next API call', async () => {
    // Measured at ~1s per case in production, so limit:300 is a five-minute
    // call held open inside a poll tick. A count bound cannot fix that — what
    // varies is latency, not cardinality.
    const db = cacheDb(Array.from({ length: 50 }, (_, i) =>
      ({ case_id: `C${i}`, case_dropbox: `https://db.com/scl/fo/${i}` })));

    let now = 1_000_000;
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    dropbox.getSharedLinkMetadata.mockImplementation(async () => {
      now += 1000;                                    // each call "costs" 1s
      return { id: 'id:x', path_lower: '/r/  x', path_display: 'X' };
    });

    const out = await sync.refreshCaseFolderCache(db, { maxRuntimeMs: 5000 });
    spy.mockRestore();

    expect(out.timed_out).toBe(true);
    expect(out.resolved).toBe(5);                     // not all 50
    expect(out.candidates).toBe(50);
    // The check runs BEFORE the call, so the bound is never overshot by a
    // full Dropbox round trip.
    expect(dropbox.getSharedLinkMetadata).toHaveBeenCalledTimes(5);
  });

  test('finishing inside the bound reports timed_out false', async () => {
    const db = cacheDb([{ case_id: 'C1', case_dropbox: 'https://db.com/scl/fo/1' }]);
    dropbox.getSharedLinkMetadata.mockResolvedValue({
      id: 'id:x', path_lower: '/  law office/   cases/  active cases/  x', path_display: 'X',
    });
    const out = await sync.refreshCaseFolderCache(db);
    expect(out.timed_out).toBe(false);
    expect(out.scanned).toBe(1);
  });

  test('limit is clamped and inlined as a validated integer', async () => {
    const db = cacheDb([]);
    await sync.refreshCaseFolderCache(db, { limit: 99999 });
    expect(db.find('FROM entity_folders f').sql).toContain('LIMIT 2000');

    const db2 = cacheDb([]);
    await sync.refreshCaseFolderCache(db2, { limit: '1); DROP TABLE cases; --' });
    expect(db2.find('FROM entity_folders f').sql).toContain('LIMIT 300');
  });
});

// ─────────────────────────────────────────────────────────────
// The internal functions
// ─────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────
// attributionReport — the S3.3 decision instrument
// ─────────────────────────────────────────────────────────────

describe('attributionReport', () => {
  // A case whose folder resolves perfectly and holds nothing is the signature
  // of a stale cases.case_dropbox: the shared link minted at INTAKE, never
  // re-pointed after the case was filed and its contents moved. out_of_root
  // cannot see this — an intake folder is watched perfectly, just empty.

  const INTAKE = '/r/  potential/  myers, sharon denise - x5zg4hu4';

  function reportDb({ zero = [], scan = [], cached = 10 } = {}) {
    const db = makeDb({ cache: new Array(cached).fill({ case_id: 'x', path_lower: '/z' }) });
    db.zeroAttribution = zero;
    db.scanRows = scan;
    return db;
  }

  test('MUTATES NOTHING — no links, no cache writes, no events', async () => {
    const db = reportDb({
      zero: [{ case_id: 'X5zg4hU4', path_lower: INTAKE }],
      scan: [
        { id: 1, path_lower: `${INTAKE}/old.pdf`, status: 'deleted', has_case_link: 0 },
        { id: 2, path_lower: '/r/  active/  case a/live.pdf', status: 'active', has_case_link: 1 },
      ],
    });

    await sync.attributionReport(db);

    expect(db.all('INSERT').length).toBe(0);
    expect(db.all('UPDATE').length).toBe(0);
    expect(db.all('DELETE').length).toBe(0);
    expect(domainEvents.emit).not.toHaveBeenCalled();
  });

  test('DELETED residue reads as empty-abandoned — the single-folder model holds', async () => {
    // Files were here and were moved out. That is the lifecycle the ruling
    // assumed, now measured rather than inferred from one example.
    const db = reportDb({
      zero: [{ case_id: 'X5zg4hU4', path_lower: INTAKE }],
      scan: [
        { id: 1, path_lower: `${INTAKE}/a.pdf`, status: 'deleted', has_case_link: 0 },
        { id: 2, path_lower: `${INTAKE}/b.pdf`, status: 'deleted', has_case_link: 0 },
      ],
    });

    const out = await sync.attributionReport(db);

    expect(out.zero_attribution_cases).toBe(1);
    expect(out.residue_total).toBe(2);
    expect(out.residue_deleted).toBe(2);
    expect(out.residue_active_linked_elsewhere).toBe(0);
    expect(out.verdict).toMatch(/empty_abandoned/);
  });

  test('LIVE residue linked to another case re-opens multi-folder', async () => {
    // A live file under case A's folder attributed to case B is either a
    // mis-link or a genuinely shared folder — the finding that would overturn
    // the ruling, so it must not be averaged away into a total.
    const db = reportDb({
      zero: [{ case_id: 'X5zg4hU4', path_lower: INTAKE }],
      scan: [
        { id: 1, path_lower: `${INTAKE}/gone.pdf`, status: 'deleted', has_case_link: 0 },
        { id: 2, path_lower: `${INTAKE}/live.pdf`, status: 'active',  has_case_link: 1 },
      ],
    });

    const out = await sync.attributionReport(db);

    expect(out.residue_active_linked_elsewhere).toBe(1);
    expect(out.residue_deleted).toBe(1);
    expect(out.verdict).toMatch(/live_residue/);
  });

  test('ACTIVE UNLINKED residue is flagged as a SWEEP BUG, not a lifecycle signal', async () => {
    // attributeUnlinked links exactly this shape, so after a full lap the
    // count should be structurally zero. Non-zero means the sweep is broken —
    // a completely different investigation, and it must never be mistaken for
    // evidence about case folders.
    const db = reportDb({
      zero: [{ case_id: 'X5zg4hU4', path_lower: INTAKE }],
      scan: [{ id: 1, path_lower: `${INTAKE}/orphan.pdf`, status: 'active', has_case_link: 0 }],
    });

    const out = await sync.attributionReport(db);

    expect(out.residue_active_unlinked).toBe(1);
    expect(out.WARNING).toMatch(/investigate the sweep/);
    // Deliberately excluded from the verdict.
    expect(out.verdict).toMatch(/empty_abandoned/);
  });

  test('attribution matching is segment-safe, same walk as the sweep', async () => {
    const db = reportDb({
      zero: [{ case_id: 'A', path_lower: '/x/  case a' }],
      scan: [
        { id: 1, path_lower: '/x/  case ab/f.pdf', status: 'deleted', has_case_link: 0 },
        { id: 2, path_lower: '/x/  case a/f.pdf',  status: 'deleted', has_case_link: 0 },
      ],
    });

    const out = await sync.attributionReport(db);

    expect(out.residue_total).toBe(1);            // NOT 2
    expect(out.sample[0].case_id).toBe('A');
  });

  test('no zero-attribution cases short-circuits without scanning documents', async () => {
    const db = reportDb({ zero: [] });
    const out = await sync.attributionReport(db);

    expect(out.verdict).toBe('no_zero_attribution_cases');
    expect(out.scanned_documents).toBe(0);
    expect(db.all('SELECT d.id, d.path_lower').length).toBe(0);
  });

  test('the wall clock yields incomplete_scan rather than a wrong answer', async () => {
    const db = reportDb({
      zero: [{ case_id: 'X5zg4hU4', path_lower: INTAKE }],
      scan: [{ id: 1, path_lower: `${INTAKE}/a.pdf`, status: 'deleted', has_case_link: 0 }],
    });

    // maxRuntimeMs must be a POSITIVE integer — _int rejects <= 0 and falls
    // back to the default, so the clock has to be moved instead.
    let now = 1_000_000;
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => { now += 1000; return now; });
    const out = await sync.attributionReport(db, { maxRuntimeMs: 1 });
    spy.mockRestore();

    expect(out.timed_out).toBe(true);
    expect(out.verdict).toBe('incomplete_scan');   // counts are a lower bound, not an answer
  });

  test('sample is worst-residue first and reports its own truncation', async () => {
    const db = reportDb({
      zero: [
        { case_id: 'SMALL', path_lower: '/x/  small' },
        { case_id: 'BIG',   path_lower: '/x/  big' },
      ],
      scan: [
        { id: 1, path_lower: '/x/  small/a.pdf', status: 'deleted', has_case_link: 0 },
        { id: 2, path_lower: '/x/  big/a.pdf',   status: 'deleted', has_case_link: 0 },
        { id: 3, path_lower: '/x/  big/b.pdf',   status: 'deleted', has_case_link: 0 },
      ],
    });

    const out = await sync.attributionReport(db, { sample: 1 });

    expect(out.cases_with_residue).toBe(2);
    expect(out.sample.length).toBe(1);
    expect(out.sample[0].case_id).toBe('BIG');
    expect(out.sample_truncated).toBe(true);
  });

  test('the scan dedupes documents carrying several case links', async () => {
    // GROUP BY d.id in the query; asserted here so nobody removes it and
    // silently multiplies residue by link count.
    const db = reportDb({ zero: [{ case_id: 'A', path_lower: '/x/  case a' }] });
    await sync.attributionReport(db);
    expect(db.find('SELECT d.id, d.path_lower').sql).toContain('GROUP BY d.id');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// S3.2 — the roots admin surface
//
// The validation lives in the SERVICE, not the route, because routes/
// api.documents.js owns no SQL and every one of these rules needs to read the
// existing roots to decide. So this is where the substance is tested; the route
// suite asserts only that each failure arrives as the right HTTP status.
// ═════════════════════════════════════════════════════════════════════════════

describe('addRoot — validation', () => {
  const ACTIVE = '/  Law Office/   Cases/  Active Cases';

  /** A db carrying one enabled root at ACTIVE unless told otherwise. */
  const rootsDb = (rows = [root({ path: ACTIVE })]) => makeDb({ roots: rows });

  test('a path that does not exist yet STILL CREATES the root, with a warning', async () => {
    // Three of the seeded roots are created lazily by the upload / e-sign /
    // forms ladders and do not exist in Dropbox today. syncRoot already treats
    // path/not_found as an EMPTY root rather than an error; rejecting one here
    // would make the two halves disagree about the same legitimate state.
    const db = rootsDb();
    dropbox.getMetadata.mockRejectedValue(dbxError(409, 'path/not_found/...'));

    const out = await sync.addRoot(db, { path: '/  Law Office/   Cases/  Not Yet' });

    expect(out.warning).toMatch(/does not exist yet/);
    expect(out.root.path).toBe('/  Law Office/   Cases/  Not Yet');
    expect(db.find('INSERT INTO document_sync_roots')).toBeTruthy();
  });

  test('D4: the stat before the insert goes through the seam with the caller\'s credential', async () => {
    const db = rootsDb();
    dropbox.getMetadata.mockResolvedValue({ '.tag': 'folder', id: 'id:x' });
    await sync.addRoot(db, { path: '/  Law Office/  Other' }, { credentialId: 8 });
    expect(dropbox.getMetadata).toHaveBeenLastCalledWith(db, { path: '/  Law Office/  Other', credentialId: 8 });
  });

  test('a NEW root is enabled, un-backfilled and cursorless — emissions OFF by construction', async () => {
    // This is what makes an add button safe to expose at all: the first walk
    // of a 40,000-file folder cannot storm the trigger engine, because mode is
    // derived from backfill_done and a new root has it at 0.
    const db = rootsDb();
    dropbox.getMetadata.mockResolvedValue({ '.tag': 'folder', id: 'id:x' });

    const out = await sync.addRoot(db, { path: '/  Law Office/  Other' });

    const ins = db.find('INSERT INTO document_sync_roots');
    expect(ins.sql).toContain('enabled, backfill_done, sync_cursor');
    expect(ins.sql).toContain('VALUES (?, ?, 1, 0, NULL)');
    expect(out.root.backfill_done).toBe(false);
    expect(out.root.has_cursor).toBe(false);
  });

  test('a DUPLICATE path is rejected — and case-insensitively, because Dropbox is', async () => {
    // "/Foo" and "/foo" are the SAME FOLDER to the Dropbox API, and this
    // engine attributes entirely on path_lower. Two roots differing only in
    // case are one folder walked twice.
    const db = rootsDb();
    dropbox.getMetadata.mockResolvedValue({ '.tag': 'folder' });

    await expect(sync.addRoot(db, { path: ACTIVE })).rejects.toThrow(/already a sync root/);
    await expect(sync.addRoot(db, { path: ACTIVE.toUpperCase() }))
      .rejects.toThrow(/already a sync root/);
    expect(db.find('INSERT INTO document_sync_roots')).toBeUndefined();
  });

  test('NESTED INSIDE an existing root is rejected, naming the conflict', async () => {
    const db = rootsDb();
    dropbox.getMetadata.mockResolvedValue({ '.tag': 'folder' });

    await expect(sync.addRoot(db, { path: ACTIVE + '/  Smith, John - 12345' }))
      .rejects.toThrow(/sits INSIDE root 1/);
    expect(db.find('INSERT INTO document_sync_roots')).toBeUndefined();
  });

  test('CONTAINING an existing root is rejected too — nesting is symmetric', async () => {
    // The double-walk costs the same in either direction, so a check that only
    // looked downward would leave half the hazard open.
    const db = rootsDb();
    dropbox.getMetadata.mockResolvedValue({ '.tag': 'folder' });

    await expect(sync.addRoot(db, { path: '/  Law Office/   Cases' }))
      .rejects.toThrow(/CONTAINS root 1/);
  });

  test('a SEGMENT-BOUNDARY lookalike is NOT nesting', async () => {
    // "/x/  case a" does not contain "/x/  case ab". The nesting check reuses
    // _underRoot for exactly the reason attribution does.
    const db = makeDb({ roots: [root({ path: '/x/  case a' })] });
    dropbox.getMetadata.mockResolvedValue({ '.tag': 'folder' });

    const out = await sync.addRoot(db, { path: '/x/  case ab' });
    expect(out.root.path).toBe('/x/  case ab');
  });

  test('a DISABLED root does not block — it is inert and cannot double-walk', async () => {
    const db = makeDb({ roots: [root({ path: ACTIVE, enabled: 0 })] });
    dropbox.getMetadata.mockResolvedValue({ '.tag': 'folder' });

    const out = await sync.addRoot(db, { path: ACTIVE + '/  Sub' });
    expect(out.root.path).toBe(ACTIVE + '/  Sub');
  });

  test('an OVER-LONG path is REJECTED, not clamped', async () => {
    // The one place in this stack that does not clamp, and deliberately: a
    // truncated path is not a shortened label, it is a DIFFERENT FOLDER —
    // very likely the parent, which exists, and which would then be walked
    // recursively. The clamp everywhere else prevents silent truncation; here
    // silence is the truncation's whole danger.
    const db = rootsDb();
    await expect(sync.addRoot(db, { path: '/' + 'x'.repeat(sync.ROOT_PATH_MAX) }))
      .rejects.toThrow(/rejected rather than shortened/);
    expect(dropbox.getMetadata).not.toHaveBeenCalled();
  });

  test('a note IS clamped — a shortened note is harmless', async () => {
    const db = rootsDb();
    dropbox.getMetadata.mockResolvedValue({ '.tag': 'folder' });

    await sync.addRoot(db, { path: '/  Law Office/  N', note: 'n'.repeat(400) });

    const ins = db.find('INSERT INTO document_sync_roots');
    expect(ins.params[1].length).toBe(sync.ROOT_NOTE_MAX);
  });

  test('a FILE is rejected — a root must be a folder', async () => {
    // list_folder against a file fails on every tick forever, with a message
    // nobody can act on without knowing this.
    const db = rootsDb();
    dropbox.getMetadata.mockResolvedValue({ '.tag': 'file', id: 'id:f' });

    await expect(sync.addRoot(db, { path: '/  Law Office/  a.pdf' }))
      .rejects.toThrow(/is a file/);
    expect(db.find('INSERT INTO document_sync_roots')).toBeUndefined();
  });

  test('the account ROOT and an id: handle are both refused', async () => {
    const db = rootsDb();
    await expect(sync.addRoot(db, { path: '/' })).rejects.toThrow(/account root/);
    await expect(sync.addRoot(db, { path: 'id:abc' })).rejects.toThrow(/must start with/);
    await expect(sync.addRoot(db, { path: '   ' })).rejects.toThrow(/required/);
  });

  test('LEADING SPACES SURVIVE — they are this firm\'s sort keys, not formatting', async () => {
    const db = makeDb({ roots: [] });
    dropbox.getMetadata.mockResolvedValue({ '.tag': 'folder' });

    await sync.addRoot(db, { path: '/  Law Office/   Cases/  New/' });

    // Trailing slash stripped, every leading space intact.
    expect(db.find('INSERT INTO document_sync_roots').params[0])
      .toBe('/  Law Office/   Cases/  New');
  });

  test('a REAL provider failure propagates — only path/not_found is a warning', async () => {
    const db = rootsDb();
    dropbox.getMetadata.mockRejectedValue(new Error('dropbox not connected'));

    await expect(sync.addRoot(db, { path: '/  Law Office/  X' }))
      .rejects.toThrow(/not connected/);
    expect(db.find('INSERT INTO document_sync_roots')).toBeUndefined();
  });
});

describe('setRootEnabled', () => {
  test('flips enabled and reads the row back', async () => {
    const db = makeDb({ roots: [root({ enabled: 1 })] });

    const off = await sync.setRootEnabled(db, 1, false);
    expect(off.enabled).toBe(false);

    const on = await sync.setRootEnabled(db, 1, true);
    expect(on.enabled).toBe(true);
  });

  test('an unknown id is null, not a throw', async () => {
    expect(await sync.setRootEnabled(makeDb({ roots: [root()] }), 99, false)).toBeNull();
  });

  test('ENABLING re-checks nesting — the back door doubles the walk exactly as much', async () => {
    // A conflict cannot be created by adding (that path is guarded), but it CAN
    // be created by disabling the outer root, adding the inner one, then
    // switching the outer back on.
    const db = makeDb({ roots: [
      root({ id: 1, path: '/  Law Office/   Cases', enabled: 0 }),
      root({ id: 2, path: '/  Law Office/   Cases/  Active Cases', enabled: 1 }),
    ] });

    await expect(sync.setRootEnabled(db, 1, true)).rejects.toThrow(/cannot enable/);
    // And the row did not move.
    expect((await sync.getRoot(db, 1)).enabled).toBe(false);
  });

  test('DISABLING is never blocked — it is the safe direction', async () => {
    const db = makeDb({ roots: [
      root({ id: 1, path: '/  Law Office/   Cases', enabled: 1 }),
      root({ id: 2, path: '/  Law Office/   Cases/  Active Cases', enabled: 1 }),
    ] });
    expect((await sync.setRootEnabled(db, 1, false)).enabled).toBe(false);
  });
});

describe('listRoots / getRoot — what the panel is allowed to see', () => {
  test('DISABLED roots are listed — the panel exists to manage them', async () => {
    const db = makeDb({ roots: [root({ id: 1 }), root({ id: 2, enabled: 0, path: '/b' })] });
    const rows = await sync.listRoots(db);
    expect(rows.map(r => r.id)).toEqual([1, 2]);
    expect(rows[1].enabled).toBe(false);
  });

  test('THE CURSOR NEVER LEAVES THE SERVER — only whether one exists', async () => {
    // It is an opaque multi-kilobyte Dropbox paging token. It means nothing to
    // a human and shipping it to a browser on every panel open is pure weight.
    const db = makeDb({ roots: [root({ sync_cursor: 'AAEjfk...' })] });
    const [r] = await sync.listRoots(db);

    expect(r.has_cursor).toBe(true);
    expect(r.sync_cursor).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain('AAEjfk');
  });

  test('tinyints come back as real booleans', async () => {
    const db = makeDb({ roots: [root({ enabled: 1, backfill_done: 1 })] });
    const [r] = await sync.listRoots(db);
    expect(r.enabled).toBe(true);
    expect(r.backfill_done).toBe(true);
  });

  test('getRootRaw DOES carry the cursor — syncRoot needs it', async () => {
    const db = makeDb({ roots: [root({ sync_cursor: 'cur-1' })] });
    expect((await sync.getRootRaw(db, 1)).sync_cursor).toBe('cur-1');
  });
});

describe('isSyncEnabled — one reader for the kill switch', () => {
  test.each([['1', true], ['0', false], ['', false], ['1 ', false], ['true', false]])(
    '%p → %p', async (value, expected) => {
      const db = makeDb({ roots: [], settings: { documents_sync_enabled: value } });
      expect(await sync.isSyncEnabled(db)).toBe(expected);
    });

  test('ABSENT is disabled — fail-closed', async () => {
    expect(await sync.isSyncEnabled(makeDb({ roots: [], settings: {} }))).toBe(false);
  });
});

describe('latestJobReports — reading what the recurring reports last said', () => {
  const JOBS = [
    { id: 10, name: 'Documents Case Folder Cache', status: 'pending',
      function_name: 'documents_refresh_case_cache' },
  ];
  const envelope = (output) => ({ success: true, output });

  test('a FAILED newest run does not hide the last run that produced figures', async () => {
    // Verified against production 2026-08-27: the newest eight runs of
    // documents_refresh_case_cache had all failed. A panel showing only the
    // newest row renders an empty diagnostics block, which reads as "nothing
    // to report" — the one meaning it does not have.
    const db = makeDb({ roots: [] });
    db.jobRows = JOBS;
    db.resultRows = [
      { id: 3, job_id: 10, status: 'failed', output_data: null,
        error_message: "Can't add new command when connection is in closed state",
        duration_ms: 212058, executed_at: '2026-08-27T04:26:35Z' },
      { id: 2, job_id: 10, status: 'failed', output_data: null,
        error_message: 'same', duration_ms: 215447, executed_at: '2026-08-27T04:12:40Z' },
      { id: 1, job_id: 10, status: 'success', duration_ms: 900,
        executed_at: '2026-08-26T20:00:00Z',
        output_data: envelope({ resolved: 300, failed: 0, out_of_root: ['C1', 'C2'] }) },
    ];

    const [slot] = await sync.latestJobReports(db, ['documents_refresh_case_cache']);

    expect(slot.last_run.status).toBe('failed');
    expect(slot.consecutive_failures).toBe(2);
    expect(slot.last_report.report.out_of_root).toEqual(['C1', 'C2']);
  });

  test('a KILL-SWITCH SKIP is not a report — it looked at nothing', async () => {
    // Every "successful" row in production before the failures was a skip.
    // Treating one as findings would render "0 cases out of root" from a run
    // that never opened the table.
    const db = makeDb({ roots: [] });
    db.jobRows = JOBS;
    db.resultRows = [
      { id: 1, job_id: 10, status: 'success', duration_ms: 77,
        executed_at: '2026-08-26T20:02:09Z',
        output_data: envelope({ skipped: true, reason: 'documents_sync_enabled is not "1"' }) },
    ];

    const [slot] = await sync.latestJobReports(db, ['documents_refresh_case_cache']);

    expect(slot.last_run.skipped).toBe(true);
    expect(slot.last_run.skip_reason).toMatch(/not "1"/);
    expect(slot.last_report).toBeNull();
  });

  test('the report is the INNER object — output_data is the whole envelope', async () => {
    const db = makeDb({ roots: [] });
    db.jobRows = JOBS;
    db.resultRows = [{
      id: 1, job_id: 10, status: 'success', duration_ms: 10,
      executed_at: '2026-08-27T00:00:00Z',
      output_data: envelope({ resolved: 5, out_of_root: [] }),
    }];

    const [slot] = await sync.latestJobReports(db, ['documents_refresh_case_cache']);
    expect(slot.last_report.report.resolved).toBe(5);
    expect(slot.last_report.report.success).toBeUndefined();
  });

  test('a function with NO scheduled job still gets an entry', async () => {
    // documents_attribution_report is deliberately unscheduled. An absent key
    // would make the panel render nothing where it must render "never run".
    const db = makeDb({ roots: [] });
    db.jobRows = [];
    db.resultRows = [];

    const out = await sync.latestJobReports(db);
    expect(out.map(s => s.function_name)).toEqual(sync.DIAGNOSTIC_FUNCTIONS);
    expect(out.every(s => s.last_run === null && s.last_report === null)).toBe(true);
  });

  test('it reads only — no writes anywhere', async () => {
    const db = makeDb({ roots: [] });
    db.jobRows = JOBS;
    db.resultRows = [];
    await sync.latestJobReports(db);
    expect(db.all('INSERT').length + db.all('UPDATE').length + db.all('DELETE').length).toBe(0);
  });

  test('output_data arriving as a STRING is tolerated, not assumed parsed', async () => {
    const db = makeDb({ roots: [] });
    db.jobRows = JOBS;
    db.resultRows = [{
      id: 1, job_id: 10, status: 'success', duration_ms: 10,
      executed_at: '2026-08-27T00:00:00Z',
      output_data: JSON.stringify(envelope({ resolved: 7, out_of_root: [] })),
    }];
    const [slot] = await sync.latestJobReports(db, ['documents_refresh_case_cache']);
    expect(slot.last_report.report.resolved).toBe(7);
  });
});

describe('lib/internal_functions/documents.js', () => {
  const fns = require('../lib/internal_functions/documents');

  test('KILL SWITCH IS FAIL-CLOSED: an absent setting disables both functions', async () => {
    // A feature that walks 150,000 files does not get to default itself on
    // because a settings row was never created.
    const db = makeDb({ roots: [root()], settings: {} });

    const a = await fns.documents_sync({}, db);
    const b = await fns.documents_refresh_case_cache({}, db);

    expect(a.output.skipped).toBe(true);
    expect(b.output.skipped).toBe(true);
    expect(dropbox.listFolderPage).not.toHaveBeenCalled();
    expect(dropbox.getSharedLinkMetadata).not.toHaveBeenCalled();
  });

  test.each([['0'], [''], ['true'], ['yes'], ['1 '], [null]])(
    'a setting of %p is NOT enabled — only the exact string "1" is',
    async (value) => {
      const db = makeDb({ roots: [root()], settings: { documents_sync_enabled: value } });
      const out = await fns.documents_sync({}, db);
      expect(out.output.skipped).toBe(true);
    });

  test('"1" enables the sync and runs the reconcile sweep by default', async () => {
    const db = makeDb({ roots: [root()], settings: { documents_sync_enabled: '1' }, unlinked: [] });
    dropbox.listFolderPage.mockResolvedValue(page([], 'c1', false));

    const out = await fns.documents_sync({}, db);

    expect(out.success).toBe(true);
    expect(out.output.roots.length).toBe(1);
    expect(out.output.sweep).toBeDefined();
  });

  test('sweep:false skips the reconcile pass', async () => {
    const db = makeDb({ roots: [root()], settings: { documents_sync_enabled: '1' } });
    dropbox.listFolderPage.mockResolvedValue(page([], 'c1', false));

    const out = await fns.documents_sync({ sweep: false }, db);
    expect(out.output.sweep).toBeUndefined();
  });

  test('the full pass promotes expired pending deletes AFTER the walk (SYNC-1)', async () => {
    // AFTER on purpose: the delta this tick just consumed is a stamped row's
    // last chance to prove it exists before promotion. sweep:false must not
    // skip it — promotion is correctness, the reconcile sweep is hygiene.
    const db = makeDb({ roots: [root()], settings: { documents_sync_enabled: '1' } });
    db.pendingPromoted = 3;
    dropbox.listFolderPage.mockResolvedValue(page([], 'c1', false));

    const out = await fns.documents_sync({ sweep: false }, db);

    expect(out.output.pending_promoted).toBe(3);
    expect(out.output.pending_promotion_deferred).toBeUndefined();
    const promo = db.find("UPDATE documents SET status = 'deleted', pending_delete_at = NULL");
    expect(promo).toBeDefined();
    expect(promo.sql).toContain('INTERVAL ? MINUTE');
  });

  // ── SYNC-1b (review D2): the promotion gate ────────────────────────────
  // A stamped row's heal is a re-add somewhere in the delta. A tick that
  // cannot vouch the WHOLE estate's delta was consumed must not promote —
  // the re-adds may sit in pages it never fetched, and promoting then
  // recreates the exact invisible-documents window this arc closes.

  test('promotion is DEFERRED when a root stops short of complete', async () => {
    const db = makeDb({ roots: [root()], settings: { documents_sync_enabled: '1' } });
    db.pendingPromoted = 3;
    // has_more forever + a 1-page budget → stop:'page_cap', walk incomplete.
    dropbox.listFolderPage.mockResolvedValue(page([], 'c', true));
    dropbox.listFolderContinue.mockResolvedValue(page([], 'c', true));

    const out = await fns.documents_sync({ sweep: false, max_pages: 1 }, db);

    expect(out.output.pending_promoted).toBeUndefined();
    expect(out.output.pending_promotion_deferred).toMatch(/stopped on page_cap/);
    expect(db.find("SET status = 'deleted', pending_delete_at = NULL")).toBeUndefined();
  });

  test('promotion is DEFERRED when a root errors (e.g. Dropbox outage)', async () => {
    const db = makeDb({ roots: [root()], settings: { documents_sync_enabled: '1' } });
    db.pendingPromoted = 3;
    dropbox.listFolderPage.mockRejectedValue(new Error('dropbox is down'));

    const out = await fns.documents_sync({ sweep: false }, db);

    expect(out.output.pending_promoted).toBeUndefined();
    expect(out.output.pending_promotion_deferred).toMatch(/errored/);
    expect(db.find("SET status = 'deleted', pending_delete_at = NULL")).toBeUndefined();
  });

  test('promotion is DEFERRED when another instance holds the claim', async () => {
    // Overlapping ticks: the other instance is consuming the delta, and this
    // one cannot see whether it completed. Deferral resolves within a tick.
    const db = makeDb({ roots: [root()], settings: { documents_sync_enabled: '1' } });
    db.pendingPromoted = 3;
    db.claimWins = false;

    const out = await fns.documents_sync({ sweep: false }, db);

    expect(out.output.pending_promoted).toBeUndefined();
    expect(out.output.pending_promotion_deferred).toMatch(/claimed elsewhere/);
    expect(db.find("SET status = 'deleted', pending_delete_at = NULL")).toBeUndefined();
  });

  test('promotion is DEFERRED when the budget dies before every root is reached', async () => {
    // Root 1 eats the whole 1-page budget; root 2 is never walked at all, so
    // it does not even appear in results — the roots_considered gap is the
    // only trace, and it must gate.
    const roots2 = [root({ id: 1 }), root({ id: 2, path: '/r2' })];
    const db = makeDb({ roots: roots2, settings: { documents_sync_enabled: '1' } });
    db.pendingPromoted = 3;
    dropbox.listFolderPage.mockResolvedValue(page([], 'c', true));
    dropbox.listFolderContinue.mockResolvedValue(page([], 'c', true));

    const out = await fns.documents_sync({ sweep: false, max_pages: 1 }, db);

    expect(out.output.pending_promoted).toBeUndefined();
    expect(out.output.pending_promotion_deferred).toMatch(/never reached/);
    expect(db.find("SET status = 'deleted', pending_delete_at = NULL")).toBeUndefined();
  });

  test('promotion RUNS with empty roots in the mix — the live estate shape (B1)', async () => {
    // THE regression that shipped: two live roots ("Unsorted …") are
    // permanently path/not_found, and the empty_root early return carried no
    // `stop` key — `undefined !== 'complete'` held the gate shut on every
    // single tick and promotion was dead on arrival. An empty root is a
    // trivially completed walk; it must vouch, not defer.
    const roots2 = [root({ id: 1, sync_cursor: 'c1', backfill_done: 1 }),
                    root({ id: 5, path: '/r/unsorted' })];
    const db = makeDb({ roots: roots2, settings: { documents_sync_enabled: '1' } });
    db.pendingPromoted = 2;
    dropbox.listFolderContinue.mockResolvedValue(page([], 'c2', false)); // root 1: complete
    dropbox.listFolderPage.mockRejectedValue(dbxError(409, 'path/not_found/...')); // root 5: empty

    const out = await fns.documents_sync({ sweep: false }, db);

    expect(out.output.pending_promotion_deferred).toBeUndefined();
    expect(out.output.pending_promoted).toBe(2);
    expect(db.find("SET status = 'deleted', pending_delete_at = NULL")).toBeDefined();
  });

  test('promotion is DEFERRED when no roots are enabled at all (N2)', async () => {
    // No roots means no delta, and no delta means nothing could ever have
    // healed a stamp — vacuous-truth promotion is exactly wrong here.
    const db = makeDb({ roots: [], settings: { documents_sync_enabled: '1' } });
    db.pendingPromoted = 3;

    const out = await fns.documents_sync({ sweep: false }, db);

    expect(out.output.pending_promoted).toBeUndefined();
    expect(out.output.pending_promotion_deferred).toMatch(/no enabled roots/);
    expect(db.find("SET status = 'deleted', pending_delete_at = NULL")).toBeUndefined();
  });

  test('a future stop-less result shape defers with a diagnosable message, not "undefined"', async () => {
    // Fail-closed is the right default for an unknown result shape, but
    // "stopped on undefined" (what B1 printed before the empty_root fix)
    // sends the reader digging through return sites. Any shape that forgets
    // a `stop` key must defer AND say so legibly.
    const sync = require('../services/documentSyncService');
    const spy = jest.spyOn(sync, 'syncAll').mockResolvedValue({
      roots: [{ root_id: 9, path: '/r9', mode: 'novel_shape', pages: 0, files: 0 }],
      roots_considered: 1, pages_used: 0, cache_size: 0, elapsed_ms: 1,
    });
    try {
      const db = makeDb({ roots: [], settings: { documents_sync_enabled: '1' } });
      const out = await fns.documents_sync({ sweep: false }, db);

      expect(out.output.pending_promoted).toBeUndefined();
      expect(out.output.pending_promotion_deferred).toBe('root 9 stopped on an unknown state');
      expect(db.find("SET status = 'deleted', pending_delete_at = NULL")).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  test('root_id targets one root and runs it EVEN IF DISABLED (explicit override)', async () => {
    // `enabled` keeps a root out of the automatic rotation; it does not make
    // the root unreachable for debugging.
    const disabled = root({ id: 3, enabled: 0, path: '/r3' });
    const db = makeDb({ roots: [disabled], settings: { documents_sync_enabled: '1' } });
    dropbox.listFolderPage.mockResolvedValue(page([], 'c1', false));

    const out = await fns.documents_sync({ root_id: 3 }, db);

    expect(out.output.targeted).toBe(true);
    expect(out.output.roots[0].root_id).toBe(3);
    expect(out.output.sweep).toBeUndefined();   // off by default on a targeted run
    // SYNC-1: promotion is estate-wide and belongs to the scheduled full
    // pass; a hand-run targeted root must not trip it.
    expect(out.output.pending_promoted).toBeUndefined();
    expect(db.find("SET status = 'deleted', pending_delete_at = NULL")).toBeUndefined();
  });

  test('root_id is NOT an override for the kill switch', async () => {
    const db = makeDb({ roots: [root({ id: 3 })], settings: { documents_sync_enabled: '0' } });
    const out = await fns.documents_sync({ root_id: 3 }, db);
    expect(out.output.skipped).toBe(true);
  });

  test('an unknown root_id throws rather than silently syncing everything', async () => {
    const db = makeDb({ roots: [root()], settings: { documents_sync_enabled: '1' } });
    await expect(fns.documents_sync({ root_id: 999 }, db)).rejects.toThrow(/no sync root with id 999/);
  });

  test('refresh_case_cache returns out_of_root as its report surface', async () => {
    const db = makeDb({ roots: [root({ path: '/r' })], settings: { documents_sync_enabled: '1' } });
    db.caseRows = [{ case_id: 'OUT', case_dropbox: 'https://db.com/scl/fo/b' }];
    dropbox.getSharedLinkMetadata.mockResolvedValue({
      id: 'id:b', path_lower: '/elsewhere/  b', path_display: 'B',
    });

    const out = await fns.documents_refresh_case_cache({ limit: 10 }, db);

    expect(out.success).toBe(true);
    expect(out.output.out_of_root).toEqual(['OUT']);
  });

  test('documents_attribution_report is kill-switch gated and read-only', async () => {
    const off = makeDb({ roots: [root()], settings: {} });
    expect((await fns.documents_attribution_report({}, off)).output.skipped).toBe(true);

    const on = makeDb({ roots: [root()], settings: { documents_sync_enabled: '1' } });
    on.zeroAttribution = [];
    on.scanRows = [];
    const out = await fns.documents_attribution_report({}, on);
    expect(out.success).toBe(true);
    expect(out.output.verdict).toBe('no_zero_attribution_cases');
    expect(on.all('INSERT').length + on.all('UPDATE').length + on.all('DELETE').length).toBe(0);
  });

  test('all three functions carry __meta in the documents category (index.js auto-scan + save-time validation)', () => {
    for (const fn of [fns.documents_sync, fns.documents_refresh_case_cache,
                      fns.documents_attribution_report]) {
      expect(fn.__meta.category).toBe('documents');
      expect(typeof fn.__meta.description).toBe('string');
      expect(Array.isArray(fn.__meta.params)).toBe(true);
      for (const p of fn.__meta.params) expect(typeof p.required).toBe('boolean');
    }
  });
});
