// tests/dbPools.capture.test.js
//
/**
 * Tenancy T8b — the three pool modules build what they built before the pool
 * factory existed. startup/db.js, startup/dbReadonly.js and
 * startup/dbReport.js are loaded with mysql2 mocked and env set to fixed
 * fakes, and everything observable is captured: the exact argument of every
 * mysql.createPool call, what was registered on the pool, the
 * unrefPoolIdleSweeper call, every console line, the development ping, and
 * the shape and identity of what each module exports.
 *
 * EXPECTED below was captured on d38a158 — the commit BEFORE the factory —
 * by this same capture function, and pinned literally. A difference is a
 * change in what tenant 1's pools are built from.
 *
 * No pool is opened: mysql2.createPool is a recorder.
 */
'use strict';

const mockLog = [];
jest.mock('mysql2', () => ({
  createPool: (config) => {
    const n = mockLog.filter((e) => e[0] === 'createPool').length + 1;
    const promisePool = {
      __n: n,
      query: async (...a) => {
        mockLog.push(['query', n, a]);
        // one dead socket per pool on the marked statement: only a retry wrapper gets past it
        if (/fail-once/.test(String(a[0])) && !promisePool.__failed) {
          promisePool.__failed = true;
          throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        }
        return [[{ 1: 1 }], []];
      },
      execute: async (...a) => { mockLog.push(['execute', n, a]); return [[], []]; },
    };
    const pool = {
      __n: n,
      _removeIdleTimeoutConnectionsTimer: {},
      on: (ev, fn) => { mockLog.push(['on', n, ev, typeof fn]); return pool; },
      promise: () => { mockLog.push(['promise', n]); return promisePool; },
    };
    promisePool.pool = pool;
    mockLog.push(['createPool', n, config]);
    return pool;
  },
}));
jest.mock('../lib/unrefPoolIdleSweeper', () => ({ unrefPoolIdleSweeper: (pool) => { mockLog.push(['unref', pool.__n]); } }));

const ENV = [
  'host', 'user', 'password', 'database', 'port', 'INSTANCE_CONNECTION_NAME', 'ENVIRONMENT',
  'host_ro', 'user_ro', 'password_ro', 'database_ro', 'port_ro', 'INSTANCE_CONNECTION_NAME_RO',
  'host_report', 'user_report', 'password_report', 'database_report', 'port_report', 'INSTANCE_CONNECTION_NAME_REPORT',
  'MASTER_DATABASE', 'MASTER_CREDENTIALS_KEY',
];
const kept = {};
beforeEach(() => { for (const k of ENV) { kept[k] = process.env[k]; delete process.env[k]; } });
afterEach(() => {
  for (const k of ENV) { if (kept[k] === undefined) delete process.env[k]; else process.env[k] = kept[k]; }
  jest.restoreAllMocks();
});

const MAIN = { host: 'main.example.test', user: 'main_user', password: 'main-pw', database: 'yc_one' };
const RO = { user_ro: 'ro_user', password_ro: 'ro-pw' };
const REPORT = { user_report: 'report_user', password_report: 'report-pw' };

/** Load the three modules in a fresh registry under `env`; → everything observable, JSON-plain. */
async function capture(env) {
  Object.assign(process.env, env);
  mockLog.length = 0;
  const lines = [];
  for (const level of ['log', 'warn', 'error']) jest.spyOn(console, level).mockImplementation((...a) => { lines.push([level, a.join(' ')]); });
  const mods = {};
  jest.isolateModules(() => {
    mods.db = require('../startup/db');
    mods.ro = require('../startup/dbReadonly');
    mods.report = require('../startup/dbReport');
  });
  await new Promise((r) => setImmediate(r));          // the development ping's .then
  const shape = (m) => ({
    pool: m.__n,
    keys: Object.keys(m).sort(),
    withTransaction: typeof m.withTransaction,
  });
  // the retry wrapper: a dead socket on a read is run again once — on the main pool only
  const retries = {};
  for (const [name, m] of Object.entries(mods)) {
    if (retries[`pool ${m.__n}`]) { retries[name] = `same handle as pool ${m.__n}`; continue; }
    const before = mockLog.filter((e) => e[0] === 'query' && e[1] === m.__n).length;
    const outcome = await m.query('SELECT /* fail-once */ 1').then(() => 'answered', (e) => `rejected ${e.code}`);
    retries[name] = `${outcome} after ${mockLog.filter((e) => e[0] === 'query' && e[1] === m.__n).length - before} send(s)`;
    retries[`pool ${m.__n}`] = true;
  }
  for (const k of Object.keys(retries)) if (/^pool /.test(k)) delete retries[k];
  return JSON.parse(JSON.stringify({
    calls: mockLog.filter((e) => !(e[0] === 'query' && /fail-once/.test(String(e[2][0])))),
    lines,
    exports: { db: shape(mods.db), ro: shape(mods.ro), report: shape(mods.report) },
    reportIsRo: mods.report === mods.ro,
    deadSocketOnARead: retries,
  }));
}

const SCENARIOS = {
  'TCP, every role its own account and target': { ...MAIN, port: '3310', ...RO, host_ro: 'ro.example.test', port_ro: '3311', database_ro: 'yc_one_ro', ...REPORT, host_report: 'report.example.test', port_report: '3312', database_report: 'yc_one_report' },
  'TCP, the read-only and report roles fall back to the main target and database': { ...MAIN, ...RO, ...REPORT },
  'Cloud SQL socket': { ...MAIN, INSTANCE_CONNECTION_NAME: 'proj:region:inst', ...RO, ...REPORT, host_ro: 'ignored.example.test' },
  'Cloud SQL sockets per role': { ...MAIN, INSTANCE_CONNECTION_NAME: 'proj:region:inst', ...RO, INSTANCE_CONNECTION_NAME_RO: 'proj:region:ro', ...REPORT, INSTANCE_CONNECTION_NAME_REPORT: 'proj:region:report' },
  'a malformed instance name': { ...MAIN, INSTANCE_CONNECTION_NAME: 'not-an-instance', ...RO, ...REPORT },
  'no read-only and no report account': { ...MAIN },
  'no report account': { ...MAIN, ...RO },
  'development: the ping': { ...MAIN, ...RO, ...REPORT, ENVIRONMENT: 'development' },
  'development, no read-only account': { ...MAIN, ENVIRONMENT: 'development' },
};

// Captured on d38a158 (see the header). Do not edit to make a change pass: a
// difference here is a difference in what tenant 1 connects with.
const EXPECTED = {
  "TCP, every role its own account and target": {
    "calls": [
      [
        "createPool",
        1,
        {
          "host": "main.example.test",
          "user": "main_user",
          "password": "main-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 10,
          "waitForConnections": true,
          "queueLimit": 0,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 8,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        1
      ],
      [
        "on",
        1,
        "error",
        "function"
      ],
      [
        "promise",
        1
      ],
      [
        "createPool",
        2,
        {
          "host": "ro.example.test",
          "port": "3311",
          "user": "ro_user",
          "password": "ro-pw",
          "database": "yc_one_ro",
          "timezone": "Z",
          "connectionLimit": 3,
          "waitForConnections": true,
          "queueLimit": 0,
          "multipleStatements": false,
          "supportBigNumbers": true,
          "bigNumberStrings": true,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 2,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        2
      ],
      [
        "on",
        2,
        "error",
        "function"
      ],
      [
        "promise",
        2
      ],
      [
        "createPool",
        3,
        {
          "host": "report.example.test",
          "port": "3312",
          "user": "report_user",
          "password": "report-pw",
          "database": "yc_one_report",
          "timezone": "Z",
          "connectionLimit": 3,
          "waitForConnections": true,
          "queueLimit": 0,
          "multipleStatements": false,
          "supportBigNumbers": true,
          "bigNumberStrings": true,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 2,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        3
      ],
      [
        "on",
        3,
        "error",
        "function"
      ],
      [
        "promise",
        3
      ]
    ],
    "lines": [
      [
        "log",
        "[dbReport] reports+assistant pool on least-privilege account report_user"
      ],
      [
        "warn",
        "[db] transient ECONNRESET (read) — retrying once"
      ]
    ],
    "exports": {
      "db": {
        "pool": 1,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query",
          "withTransaction"
        ],
        "withTransaction": "function"
      },
      "ro": {
        "pool": 2,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query"
        ],
        "withTransaction": "undefined"
      },
      "report": {
        "pool": 3,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query"
        ],
        "withTransaction": "undefined"
      }
    },
    "reportIsRo": false,
    "deadSocketOnARead": {
      "db": "answered after 2 send(s)",
      "ro": "rejected ECONNRESET after 1 send(s)",
      "report": "rejected ECONNRESET after 1 send(s)"
    }
  },
  "TCP, the read-only and report roles fall back to the main target and database": {
    "calls": [
      [
        "createPool",
        1,
        {
          "host": "main.example.test",
          "user": "main_user",
          "password": "main-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 10,
          "waitForConnections": true,
          "queueLimit": 0,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 8,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        1
      ],
      [
        "on",
        1,
        "error",
        "function"
      ],
      [
        "promise",
        1
      ],
      [
        "createPool",
        2,
        {
          "host": "main.example.test",
          "port": 3306,
          "user": "ro_user",
          "password": "ro-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 3,
          "waitForConnections": true,
          "queueLimit": 0,
          "multipleStatements": false,
          "supportBigNumbers": true,
          "bigNumberStrings": true,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 2,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        2
      ],
      [
        "on",
        2,
        "error",
        "function"
      ],
      [
        "promise",
        2
      ],
      [
        "createPool",
        3,
        {
          "host": "main.example.test",
          "port": 3306,
          "user": "report_user",
          "password": "report-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 3,
          "waitForConnections": true,
          "queueLimit": 0,
          "multipleStatements": false,
          "supportBigNumbers": true,
          "bigNumberStrings": true,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 2,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        3
      ],
      [
        "on",
        3,
        "error",
        "function"
      ],
      [
        "promise",
        3
      ]
    ],
    "lines": [
      [
        "log",
        "[dbReport] reports+assistant pool on least-privilege account report_user"
      ],
      [
        "warn",
        "[db] transient ECONNRESET (read) — retrying once"
      ]
    ],
    "exports": {
      "db": {
        "pool": 1,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query",
          "withTransaction"
        ],
        "withTransaction": "function"
      },
      "ro": {
        "pool": 2,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query"
        ],
        "withTransaction": "undefined"
      },
      "report": {
        "pool": 3,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query"
        ],
        "withTransaction": "undefined"
      }
    },
    "reportIsRo": false,
    "deadSocketOnARead": {
      "db": "answered after 2 send(s)",
      "ro": "rejected ECONNRESET after 1 send(s)",
      "report": "rejected ECONNRESET after 1 send(s)"
    }
  },
  "Cloud SQL socket": {
    "calls": [
      [
        "createPool",
        1,
        {
          "socketPath": "/cloudsql/proj:region:inst",
          "user": "main_user",
          "password": "main-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 10,
          "waitForConnections": true,
          "queueLimit": 0,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 8,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        1
      ],
      [
        "on",
        1,
        "error",
        "function"
      ],
      [
        "promise",
        1
      ],
      [
        "createPool",
        2,
        {
          "socketPath": "/cloudsql/proj:region:inst",
          "user": "ro_user",
          "password": "ro-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 3,
          "waitForConnections": true,
          "queueLimit": 0,
          "multipleStatements": false,
          "supportBigNumbers": true,
          "bigNumberStrings": true,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 2,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        2
      ],
      [
        "on",
        2,
        "error",
        "function"
      ],
      [
        "promise",
        2
      ],
      [
        "createPool",
        3,
        {
          "socketPath": "/cloudsql/proj:region:inst",
          "user": "report_user",
          "password": "report-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 3,
          "waitForConnections": true,
          "queueLimit": 0,
          "multipleStatements": false,
          "supportBigNumbers": true,
          "bigNumberStrings": true,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 2,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        3
      ],
      [
        "on",
        3,
        "error",
        "function"
      ],
      [
        "promise",
        3
      ]
    ],
    "lines": [
      [
        "log",
        "[dbReport] reports+assistant pool on least-privilege account report_user"
      ],
      [
        "warn",
        "[db] transient ECONNRESET (read) — retrying once"
      ]
    ],
    "exports": {
      "db": {
        "pool": 1,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query",
          "withTransaction"
        ],
        "withTransaction": "function"
      },
      "ro": {
        "pool": 2,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query"
        ],
        "withTransaction": "undefined"
      },
      "report": {
        "pool": 3,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query"
        ],
        "withTransaction": "undefined"
      }
    },
    "reportIsRo": false,
    "deadSocketOnARead": {
      "db": "answered after 2 send(s)",
      "ro": "rejected ECONNRESET after 1 send(s)",
      "report": "rejected ECONNRESET after 1 send(s)"
    }
  },
  "Cloud SQL sockets per role": {
    "calls": [
      [
        "createPool",
        1,
        {
          "socketPath": "/cloudsql/proj:region:inst",
          "user": "main_user",
          "password": "main-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 10,
          "waitForConnections": true,
          "queueLimit": 0,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 8,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        1
      ],
      [
        "on",
        1,
        "error",
        "function"
      ],
      [
        "promise",
        1
      ],
      [
        "createPool",
        2,
        {
          "socketPath": "/cloudsql/proj:region:ro",
          "user": "ro_user",
          "password": "ro-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 3,
          "waitForConnections": true,
          "queueLimit": 0,
          "multipleStatements": false,
          "supportBigNumbers": true,
          "bigNumberStrings": true,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 2,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        2
      ],
      [
        "on",
        2,
        "error",
        "function"
      ],
      [
        "promise",
        2
      ],
      [
        "createPool",
        3,
        {
          "socketPath": "/cloudsql/proj:region:report",
          "user": "report_user",
          "password": "report-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 3,
          "waitForConnections": true,
          "queueLimit": 0,
          "multipleStatements": false,
          "supportBigNumbers": true,
          "bigNumberStrings": true,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 2,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        3
      ],
      [
        "on",
        3,
        "error",
        "function"
      ],
      [
        "promise",
        3
      ]
    ],
    "lines": [
      [
        "log",
        "[dbReport] reports+assistant pool on least-privilege account report_user"
      ],
      [
        "warn",
        "[db] transient ECONNRESET (read) — retrying once"
      ]
    ],
    "exports": {
      "db": {
        "pool": 1,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query",
          "withTransaction"
        ],
        "withTransaction": "function"
      },
      "ro": {
        "pool": 2,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query"
        ],
        "withTransaction": "undefined"
      },
      "report": {
        "pool": 3,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query"
        ],
        "withTransaction": "undefined"
      }
    },
    "reportIsRo": false,
    "deadSocketOnARead": {
      "db": "answered after 2 send(s)",
      "ro": "rejected ECONNRESET after 1 send(s)",
      "report": "rejected ECONNRESET after 1 send(s)"
    }
  },
  "a malformed instance name": {
    "calls": [
      [
        "createPool",
        1,
        {
          "socketPath": "/cloudsql/not-an-instance",
          "user": "main_user",
          "password": "main-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 10,
          "waitForConnections": true,
          "queueLimit": 0,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 8,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        1
      ],
      [
        "on",
        1,
        "error",
        "function"
      ],
      [
        "promise",
        1
      ],
      [
        "createPool",
        2,
        {
          "socketPath": "/cloudsql/not-an-instance",
          "user": "ro_user",
          "password": "ro-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 3,
          "waitForConnections": true,
          "queueLimit": 0,
          "multipleStatements": false,
          "supportBigNumbers": true,
          "bigNumberStrings": true,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 2,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        2
      ],
      [
        "on",
        2,
        "error",
        "function"
      ],
      [
        "promise",
        2
      ],
      [
        "createPool",
        3,
        {
          "socketPath": "/cloudsql/not-an-instance",
          "user": "report_user",
          "password": "report-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 3,
          "waitForConnections": true,
          "queueLimit": 0,
          "multipleStatements": false,
          "supportBigNumbers": true,
          "bigNumberStrings": true,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 2,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        3
      ],
      [
        "on",
        3,
        "error",
        "function"
      ],
      [
        "promise",
        3
      ]
    ],
    "lines": [
      [
        "error",
        "[db] INSTANCE_CONNECTION_NAME \"not-an-instance\" does not look like PROJECT:REGION:INSTANCE — connections will fail until it is corrected (NOT falling back to host)."
      ],
      [
        "error",
        "[dbReadonly] INSTANCE_CONNECTION_NAME \"not-an-instance\" does not look like PROJECT:REGION:INSTANCE — connections will fail until it is corrected (NOT falling back to host)."
      ],
      [
        "error",
        "[dbReport] INSTANCE_CONNECTION_NAME \"not-an-instance\" does not look like PROJECT:REGION:INSTANCE — connections will fail until it is corrected (NOT falling back to host)."
      ],
      [
        "log",
        "[dbReport] reports+assistant pool on least-privilege account report_user"
      ],
      [
        "warn",
        "[db] transient ECONNRESET (read) — retrying once"
      ]
    ],
    "exports": {
      "db": {
        "pool": 1,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query",
          "withTransaction"
        ],
        "withTransaction": "function"
      },
      "ro": {
        "pool": 2,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query"
        ],
        "withTransaction": "undefined"
      },
      "report": {
        "pool": 3,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query"
        ],
        "withTransaction": "undefined"
      }
    },
    "reportIsRo": false,
    "deadSocketOnARead": {
      "db": "answered after 2 send(s)",
      "ro": "rejected ECONNRESET after 1 send(s)",
      "report": "rejected ECONNRESET after 1 send(s)"
    }
  },
  "no read-only and no report account": {
    "calls": [
      [
        "createPool",
        1,
        {
          "host": "main.example.test",
          "user": "main_user",
          "password": "main-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 10,
          "waitForConnections": true,
          "queueLimit": 0,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 8,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        1
      ],
      [
        "on",
        1,
        "error",
        "function"
      ],
      [
        "promise",
        1
      ],
      [
        "createPool",
        2,
        {
          "host": "main.example.test",
          "port": 3306,
          "user": "MISSING_USER_RO",
          "password": "MISSING_PASSWORD_RO",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 3,
          "waitForConnections": true,
          "queueLimit": 0,
          "multipleStatements": false,
          "supportBigNumbers": true,
          "bigNumberStrings": true,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 2,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        2
      ],
      [
        "on",
        2,
        "error",
        "function"
      ],
      [
        "promise",
        2
      ]
    ],
    "lines": [
      [
        "warn",
        "[dbReadonly] user_ro / password_ro not set — /api/readonly/sql will fail until configured."
      ],
      [
        "warn",
        "[dbReport] user_report / password_report not set — reports+assistant are RUNNING ON THE BROAD dbReadonly POOL (fallback). Set the env vars to finish the least-privilege switch."
      ],
      [
        "warn",
        "[db] transient ECONNRESET (read) — retrying once"
      ]
    ],
    "exports": {
      "db": {
        "pool": 1,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query",
          "withTransaction"
        ],
        "withTransaction": "function"
      },
      "ro": {
        "pool": 2,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query"
        ],
        "withTransaction": "undefined"
      },
      "report": {
        "pool": 2,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query"
        ],
        "withTransaction": "undefined"
      }
    },
    "reportIsRo": true,
    "deadSocketOnARead": {
      "db": "answered after 2 send(s)",
      "ro": "rejected ECONNRESET after 1 send(s)",
      "report": "same handle as pool 2"
    }
  },
  "no report account": {
    "calls": [
      [
        "createPool",
        1,
        {
          "host": "main.example.test",
          "user": "main_user",
          "password": "main-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 10,
          "waitForConnections": true,
          "queueLimit": 0,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 8,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        1
      ],
      [
        "on",
        1,
        "error",
        "function"
      ],
      [
        "promise",
        1
      ],
      [
        "createPool",
        2,
        {
          "host": "main.example.test",
          "port": 3306,
          "user": "ro_user",
          "password": "ro-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 3,
          "waitForConnections": true,
          "queueLimit": 0,
          "multipleStatements": false,
          "supportBigNumbers": true,
          "bigNumberStrings": true,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 2,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        2
      ],
      [
        "on",
        2,
        "error",
        "function"
      ],
      [
        "promise",
        2
      ]
    ],
    "lines": [
      [
        "warn",
        "[dbReport] user_report / password_report not set — reports+assistant are RUNNING ON THE BROAD dbReadonly POOL (fallback). Set the env vars to finish the least-privilege switch."
      ],
      [
        "warn",
        "[db] transient ECONNRESET (read) — retrying once"
      ]
    ],
    "exports": {
      "db": {
        "pool": 1,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query",
          "withTransaction"
        ],
        "withTransaction": "function"
      },
      "ro": {
        "pool": 2,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query"
        ],
        "withTransaction": "undefined"
      },
      "report": {
        "pool": 2,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query"
        ],
        "withTransaction": "undefined"
      }
    },
    "reportIsRo": true,
    "deadSocketOnARead": {
      "db": "answered after 2 send(s)",
      "ro": "rejected ECONNRESET after 1 send(s)",
      "report": "same handle as pool 2"
    }
  },
  "development: the ping": {
    "calls": [
      [
        "createPool",
        1,
        {
          "host": "main.example.test",
          "user": "main_user",
          "password": "main-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 10,
          "waitForConnections": true,
          "queueLimit": 0,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 8,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        1
      ],
      [
        "on",
        1,
        "error",
        "function"
      ],
      [
        "promise",
        1
      ],
      [
        "query",
        1,
        [
          "SELECT 1"
        ]
      ],
      [
        "createPool",
        2,
        {
          "host": "main.example.test",
          "port": 3306,
          "user": "ro_user",
          "password": "ro-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 3,
          "waitForConnections": true,
          "queueLimit": 0,
          "multipleStatements": false,
          "supportBigNumbers": true,
          "bigNumberStrings": true,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 2,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        2
      ],
      [
        "on",
        2,
        "error",
        "function"
      ],
      [
        "promise",
        2
      ],
      [
        "query",
        2,
        [
          "SELECT 1"
        ]
      ],
      [
        "createPool",
        3,
        {
          "host": "main.example.test",
          "port": 3306,
          "user": "report_user",
          "password": "report-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 3,
          "waitForConnections": true,
          "queueLimit": 0,
          "multipleStatements": false,
          "supportBigNumbers": true,
          "bigNumberStrings": true,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 2,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        3
      ],
      [
        "on",
        3,
        "error",
        "function"
      ],
      [
        "promise",
        3
      ]
    ],
    "lines": [
      [
        "log",
        "[dbReport] reports+assistant pool on least-privilege account report_user"
      ],
      [
        "log",
        "[dbReadonly] connected as ro_user@main.example.test"
      ],
      [
        "log",
        "[db] connected to yc_one@main.example.test as main_user"
      ],
      [
        "warn",
        "[db] transient ECONNRESET (read) — retrying once"
      ]
    ],
    "exports": {
      "db": {
        "pool": 1,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query",
          "withTransaction"
        ],
        "withTransaction": "function"
      },
      "ro": {
        "pool": 2,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query"
        ],
        "withTransaction": "undefined"
      },
      "report": {
        "pool": 3,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query"
        ],
        "withTransaction": "undefined"
      }
    },
    "reportIsRo": false,
    "deadSocketOnARead": {
      "db": "answered after 2 send(s)",
      "ro": "rejected ECONNRESET after 1 send(s)",
      "report": "rejected ECONNRESET after 1 send(s)"
    }
  },
  "development, no read-only account": {
    "calls": [
      [
        "createPool",
        1,
        {
          "host": "main.example.test",
          "user": "main_user",
          "password": "main-pw",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 10,
          "waitForConnections": true,
          "queueLimit": 0,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 8,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        1
      ],
      [
        "on",
        1,
        "error",
        "function"
      ],
      [
        "promise",
        1
      ],
      [
        "query",
        1,
        [
          "SELECT 1"
        ]
      ],
      [
        "createPool",
        2,
        {
          "host": "main.example.test",
          "port": 3306,
          "user": "MISSING_USER_RO",
          "password": "MISSING_PASSWORD_RO",
          "database": "yc_one",
          "timezone": "Z",
          "connectionLimit": 3,
          "waitForConnections": true,
          "queueLimit": 0,
          "multipleStatements": false,
          "supportBigNumbers": true,
          "bigNumberStrings": true,
          "enableKeepAlive": true,
          "keepAliveInitialDelay": 10000,
          "maxIdle": 2,
          "idleTimeout": 30000
        }
      ],
      [
        "unref",
        2
      ],
      [
        "on",
        2,
        "error",
        "function"
      ],
      [
        "promise",
        2
      ]
    ],
    "lines": [
      [
        "warn",
        "[dbReadonly] user_ro / password_ro not set — /api/readonly/sql will fail until configured."
      ],
      [
        "warn",
        "[dbReport] user_report / password_report not set — reports+assistant are RUNNING ON THE BROAD dbReadonly POOL (fallback). Set the env vars to finish the least-privilege switch."
      ],
      [
        "log",
        "[db] connected to yc_one@main.example.test as main_user"
      ],
      [
        "warn",
        "[db] transient ECONNRESET (read) — retrying once"
      ]
    ],
    "exports": {
      "db": {
        "pool": 1,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query",
          "withTransaction"
        ],
        "withTransaction": "function"
      },
      "ro": {
        "pool": 2,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query"
        ],
        "withTransaction": "undefined"
      },
      "report": {
        "pool": 2,
        "keys": [
          "__failed",
          "__n",
          "execute",
          "pool",
          "query"
        ],
        "withTransaction": "undefined"
      }
    },
    "reportIsRo": true,
    "deadSocketOnARead": {
      "db": "answered after 2 send(s)",
      "ro": "rejected ECONNRESET after 1 send(s)",
      "report": "same handle as pool 2"
    }
  }
};

test.each(Object.keys(SCENARIOS))('%s', async (name) => {
  const got = await capture(SCENARIOS[name]);
  expect(got).toEqual(EXPECTED[name]);
});

test('tenant 1\'s pools are built with no connect-error observer and no tag: the settings each startup module passes have exactly these keys', () => {
  Object.assign(process.env, { ...MAIN, ...RO, ...REPORT });
  for (const level of ['log', 'warn', 'error']) jest.spyOn(console, level).mockImplementation(() => {});
  const passed = {};
  jest.isolateModules(() => {
    jest.doMock('../lib/dbPoolFactory', () => {
      const real = jest.requireActual('../lib/dbPoolFactory');
      const spy = (name) => (settings) => { passed[name] = settings; return real[name](settings); };
      return { ...real, buildMain: spy('buildMain'), buildReadonly: spy('buildReadonly'), buildReport: spy('buildReport') };
    });
    require('../startup/db'); require('../startup/dbReadonly'); require('../startup/dbReport');
  });
  jest.dontMock('../lib/dbPoolFactory');
  expect(Object.keys(passed).sort()).toEqual(['buildMain', 'buildReadonly', 'buildReport']);
  for (const settings of Object.values(passed)) {
    expect(Object.keys(settings).sort()).toEqual(['database', 'password', 'target', 'user']);
    expect('onConnectError' in settings).toBe(false);
    expect('tag' in settings).toBe(false);
  }
});

test('the factory: the observer sees a failed hand-out and passes the SAME error on; without one the pool\'s getConnection is left alone', () => {
  for (const level of ['log', 'warn', 'error']) jest.spyOn(console, level).mockImplementation(() => {});
  let factory; let mysql;
  jest.isolateModules(() => { factory = require('../lib/dbPoolFactory'); mysql = require('mysql2'); });
  const realCreate = mysql.createPool;
  const cores = [];
  mysql.createPool = (config) => {
    const pool = realCreate(config);
    pool.getConnection = function original(cb) { return cb(pool.__err || null, pool.__err ? undefined : { conn: pool.__n }); };
    pool.__original = pool.getConnection;
    cores.push(pool);
    return pool;
  };
  try {
    const target = factory.roleTarget('main', { host: 'x.example.test' });
    const seen = [];
    for (const build of ['buildMain', 'buildReadonly', 'buildReport']) {
      factory[build]({ target, user: 'u', password: 'p', database: 'd' });
      const plain = cores[cores.length - 1];
      expect(plain.getConnection).toBe(plain.__original);                 // tenant 1's way: untouched
      factory[build]({ target, user: 'u', password: 'p', database: 'd', tag: ' t2', onConnectError: (e) => { seen.push([build, e]); throw new Error('an observer that throws changes nothing'); } });
      const watched = cores[cores.length - 1];
      expect(watched.getConnection).not.toBe(watched.__original);
      const got = [];
      watched.getConnection((e, c) => got.push([e, c]));
      const boom = Object.assign(new Error('refused'), { code: 'ER_ACCESS_DENIED_ERROR' });
      watched.__err = boom;
      watched.getConnection((e, c) => got.push([e, c]));
      expect(got).toEqual([[null, { conn: watched.__n }], [boom, undefined]]);
      expect(got[1][0]).toBe(boom);
      expect(seen[seen.length - 1]).toEqual([build, boom]);
    }
    expect(seen).toHaveLength(3);
    expect(factory.LIMITS).toEqual({ main: 10, readonly: 3, report: 3 });
    expect(() => factory.roleTarget('admin', {})).toThrow(TypeError);
  } finally {
    mysql.createPool = realCreate;
  }
});

test('every scenario has its capture, and no capture is left over', () => {
  expect(Object.keys(EXPECTED).sort()).toEqual(Object.keys(SCENARIOS).sort());
});
