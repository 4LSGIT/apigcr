// tests/helpers/lockSessions.js
//
/**
 * A model of MySQL user-level locks across SESSIONS, for the T5 lock tests.
 *
 * Every session holds its own locks (GET_LOCK is session-scoped). A lock held
 * by another session answers GET_LOCK 0 (the wait is not modelled: a timeout),
 * the holder taking it again nests (MySQL 8 counts), RELEASE_LOCK answers 1 for
 * the holder, 0 for a lock another session holds, NULL for a free one.
 *
 * Statement shapes understood, as the code sends them — lib/dbLock's forms
 * and no other: SELECT GET_LOCK(<NAME_SQL>, ?) AS <alias>, SELECT
 * RELEASE_LOCK(<NAME_SQL>). The name is lib/dbLock.lockName(base, schema),
 * schema being the session's (the real-engine twin tests/dbLock.mysql.test.js
 * pins lockName equal to the SQL).
 * Anything else goes to the test's `handle(session, sql, params)` — a BARE
 * GET_LOCK(?, ?) / RELEASE_LOCK(?) included (Tenancy T5b: no code sends one),
 * so a site that sent one would fail its test as unscripted. A bare NAME can
 * still be held in the model (holdElsewhere('book:9')): another process on
 * the server holding it must not block a per-database lock.
 *
 * pool(): `query` hands each statement to the NEXT session in turn, as a
 * busy pool may (it is what makes a pool-level lock pair land on two sessions);
 * `getConnection` pins a session ({ query, release, destroy }).
 */
'use strict';

const dbLock = require('../../lib/dbLock');

const SUFFIXED_GET = `SELECT GET_LOCK(${dbLock.NAME_SQL}, ?) AS `;

function lockWorld({ schema = 'yc_app', handle = () => { throw new Error('unscripted'); } } = {}) {
  const owners = new Map();   // name → { session, count }
  const log = [];             // [session, sql, params]
  let nextSession = 0;

  function get(session, name) {
    const o = owners.get(name);
    if (o && o.session !== session) return 0;
    if (o) o.count++; else owners.set(name, { session, count: 1 });
    return 1;
  }
  function rel(session, name) {
    const o = owners.get(name);
    if (!o) return null;
    if (o.session !== session) return 0;
    if (--o.count === 0) owners.delete(name);
    return 1;
  }

  function runner(session) {
    return async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      log.push([session, s, params]);
      if (s.startsWith(SUFFIXED_GET)) {
        const alias = s.slice(SUFFIXED_GET.length);
        return [[{ [alias]: get(session, dbLock.lockName(params[0], schema)) }]];
      }
      if (s === dbLock.RELEASE_SQL) return [[{ r: rel(session, dbLock.lockName(params[0], schema)) }]];
      return handle(session, s, params);
    };
  }

  const state = { released: 0, destroyed: 0, pinned: 0 };
  const world = {
    log,
    state,
    owners,
    /** The names held, as { name: session }. */
    held: () => Object.fromEntries([...owners].map(([n, o]) => [n, o.session])),
    /** Another session takes `name` and keeps it: a sibling instance (the per-database name), or any other process on the server (a bare name — which must block nothing). */
    holdElsewhere: (name) => get('elsewhere', name),
    /** The holder loses `name` (its RELEASE then answers NULL) — or, with `to`, another session has it (0). */
    lose: (name, to = null) => { if (to) owners.set(name, { session: to, count: 1 }); else owners.delete(name); },
    suffixed: (base) => dbLock.lockName(base, schema),
    pool() {
      const SESSIONS = 4;
      return {
        query: (sql, params) => runner(`pool#${(nextSession++ % SESSIONS) + 1}`)(sql, params),
        async getConnection() {
          const id = `conn#${++state.pinned}`;
          return {
            id,
            query: runner(id),
            release: () => { state.released++; },
            destroy: () => {
              state.destroyed++;
              for (const [n, o] of owners) if (o.session === id) owners.delete(n);   // closing a session frees its locks
            },
          };
        },
      };
    },
    /** One connection, no getConnection — a transaction's connection. */
    connection(id = 'tx#1') {
      return { id, query: runner(id), release() {}, destroy() {} };
    },
  };
  return world;
}

/** The lock statements of a log, as [session, kind, name-ish] for order checks. */
function lockSteps(log) {
  return log
    .filter(([, s]) => /GET_LOCK|RELEASE_LOCK/.test(s))
    .map(([session, s, p]) => {
      const kind = /GET_LOCK/.test(s) ? 'GET' : 'RELEASE';
      const form = s.includes('DATABASE()') ? 'suffixed' : 'bare';   // 'bare' would be a regression: nothing sends one
      return [session, kind, form, p[0]];
    });
}

module.exports = { lockWorld, lockSteps };
