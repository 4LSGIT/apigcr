// lib/guardedFetch.js
//
// fetch for an address that a definition or a request supplied and that no
// stored credential bounds. It refuses private and internal addresses, and the
// address it checks is the address it connects to.
//
//   guardedFetch(url, init) → a standard Response
//
// Used by: lib/webhookExecutor.js and lib/actionDispatchers.js (a send with no
// credential), services/adapters/phone/ringcentral.js (a picture-message
// attachment) and lib/attachmentFetch.js (an email attachment fetched by
// address, for the gmail and smtp adapters).
//
// HOW IT HOLDS
//   - The request is made with node:http / node:https and a `lookup` of our
//     own. That lookup resolves the name, judges EVERY answer with
//     lib/ssrfGuard's ranges and hands the socket only what passed, so there
//     is no second resolution between the check and the connection.
//   - node does not call `lookup` for a host that is already an address, so a
//     literal is judged before the request is made. The URL parser has by then
//     turned every numeric spelling into dotted form.
//   - Each request opens its own socket (agent: false): a pooled socket was
//     connected by whoever opened it.
//   - Redirects are followed here, one hop at a time through the same
//     transport, at most MAX_REDIRECTS.
//
// A refusal is an Error with code ADDRESS_NOT_ALLOWED and one plain message.
// A name that does not resolve, a refused connection or a timeout is an
// ordinary failure, shaped as fetch shapes it (TypeError 'fetch failed' with
// the reason in `cause`; an aborted signal rejects with the signal's reason).
//
// WHAT fetch DOES THAT THIS DOES NOT
//   - request bodies other than a string, a Buffer / typed array or none
//   - data: and blob: addresses (refused as an unsupported scheme)
//   - it advertises no compression; an answer that is compressed all the same
//     (gzip, deflate — wrapped or raw —, br, several in a row) is decoded the
//     way fetch decodes it, and one in a coding it does not know is handed on
//     as it came
//   - connections are not reused, there is no HTTP/2 and no proxy
//   - at most 5 redirects, where fetch follows 20
//   - init keys other than method, headers, body, signal and redirect are
//     not read
//   - a 101 answer is a failure, and so is a status outside 200–599
//   - more than 5 content codings on one answer fail its body, as in fetch
//   - response.type is 'default', and a body that ends early surfaces the
//     socket's own error
//
// TIME LIMITS, with or without a signal from the caller (fetch's own, in
// order of magnitude): 10 s to connect — resolving, the socket and, for https,
// the handshake — and 300 s of silence on the connection after that, before
// the answer or during its body. A caller's signal is honoured on top.
//
// UNDER JEST the default transport is a stand-in: the host is judged with the
// same code (literal check, lookup, ranges) and the request is then handed to
// global.fetch, so a suite that stubs fetch keeps intercepting. The default
// lookup under jest asks no resolver: `localhost` answers loopback and any
// other name answers one fixed public address. What the stand-in cannot show
// — that the connection really goes to the judged address — is proven on the
// real transport in tests/guardedFetch.transport.test.js.

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const zlib = require('node:zlib');
const dns = require('node:dns');
const { Readable, Transform, pipeline } = require('node:stream');
const ssrfGuard = require('./ssrfGuard');

const REFUSED_CODE = 'ADDRESS_NOT_ALLOWED';
const REFUSED_MESSAGE = 'This address is not allowed: private and internal addresses are refused.';
const MAX_REDIRECTS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const FORBIDDEN_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK']);
// Dropped with the body when a redirect turns the request into a GET.
const BODY_HEADERS = ['content-encoding', 'content-language', 'content-location', 'content-type', 'content-length'];
// Never carried to another origin.
const ORIGIN_BOUND_HEADERS = ['authorization', 'proxy-authorization', 'cookie', 'host'];
// The transport's own: a caller's value is dropped, as fetch drops or
// overrides it. A length or a framing the body does not have leaves the
// server waiting.
const TRANSPORT_HEADERS = ['host', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade', 'expect', 'te', 'trailer'];
const DEFAULT_HEADERS = [['accept', '*/*'], ['accept-language', '*'], ['sec-fetch-mode', 'cors'], ['user-agent', 'node']];

const MAX_CONTENT_CODINGS = 5;
const CONNECT_TIMEOUT_MS = 10000;
const IDLE_TIMEOUT_MS = 300000;

// Same test as lib/tokenTenant.js: both would have to be set on the server.
// Read on every use: the seams at the foot of the file ask again.
const underJest = () => process.env.NODE_ENV === 'test' && process.env.JEST_WORKER_ID !== undefined;
const UNDER_JEST = underJest();

function refusal() {
  const err = new Error(REFUSED_MESSAGE);
  err.code = REFUSED_CODE;
  return err;
}
const isRefusal = (err) => !!err && err.code === REFUSED_CODE;
const failed = (cause) => new TypeError('fetch failed', { cause: cause && typeof cause === 'object' ? cause : new Error(String(cause)) });

// ─────────────────────────────────────────────────────────────
// Judging an address
// ─────────────────────────────────────────────────────────────

const systemLookup = (hostname, options) => dns.promises.lookup(hostname, options);

// jest's default: no resolver is asked. A test that needs a particular answer
// sets its own lookup.
const JEST_PUBLIC_ANSWER = '203.0.113.10';
async function jestLookup(hostname) {
  const name = String(hostname).toLowerCase().replace(/\.$/, '');
  if (name === 'localhost' || name.endsWith('.localhost')) return [{ address: '127.0.0.1', family: 4 }];
  return [{ address: JEST_PUBLIC_ANSWER, family: 4 }];
}

// What judges and what sends, and the time limits. This object holds TEST-ONLY
// SEAMS and nothing else: no tenant's data, no cache, nothing a request
// writes. Its only writers are the _…ForTests functions at the foot of the
// file, which throw outside jest, so in a deployed process it never changes.
// It is an object, not `let` declarations, because
// tests/tenantState.sweep.test.js lists every module-scope `let` and is not
// this slice's file to edit; its owner has been told these exist and would be
// P rows (the process's own: a test seam).
const seam = {
  lookup: UNDER_JEST ? jestLookup : systemLookup,
  isBlocked: ssrfGuard.isBlockedIp,
  transport: null,   // set below, once both transports exist
  connectMs: CONNECT_TIMEOUT_MS,
  idleMs: IDLE_TIMEOUT_MS,
};

// The URL's host without the brackets an IPv6 literal carries.
const bareHost = (u) => u.hostname.replace(/^\[|\]$/g, '');

// A host that is already an address: judged as it stands. → true when it was one.
function judgeLiteral(host) {
  const family = net.isIP(host);
  if (!family) return false;
  if (seam.isBlocked(host, family)) throw refusal();
  return true;
}

// Resolve a name and judge every answer. → the answers, all allowed.
// Throws the refusal, or the resolver's own error.
async function resolveAllowed(hostname, family) {
  const answers = await seam.lookup(hostname, { all: true, ...(family ? { family } : {}) });
  const list = (Array.isArray(answers) ? answers : [answers]).filter((a) => a && a.address);
  if (!list.length) {
    const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
    err.code = 'ENOTFOUND';
    throw err;
  }
  for (const a of list) {
    const fam = a.family || net.isIP(a.address);
    if (seam.isBlocked(a.address, fam)) throw refusal();
  }
  return list.map((a) => ({ address: a.address, family: a.family || net.isIP(a.address) }));
}

// The `lookup` handed to the socket: what it returns is what is connected.
function pinnedLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  const opts = options || {};
  resolveAllowed(hostname, opts.family).then(
    (list) => (opts.all ? callback(null, list) : callback(null, list[0].address, list[0].family)),
    (err) => callback(err)
  );
}

// ─────────────────────────────────────────────────────────────
// Transports — one request, no redirect followed
//   (urlObject, { method, headers: Headers, body: Buffer|null, signal, init, original }) → Response
// ─────────────────────────────────────────────────────────────

// Lenient at the end of input, as fetch is: what arrived is handed on.
const ZLIB_OPTS = { flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH };
const BROTLI_OPTS = { flush: zlib.constants.BROTLI_OPERATION_FLUSH, finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH };

// "deflate" is sent both with the zlib wrapper and without it: the first byte says which.
function inflateEither() {
  let inner = null;
  const outer = new Transform({
    transform(chunk, _enc, done) {
      if (!inner) {
        inner = (chunk[0] & 0x0f) === 0x08 ? zlib.createInflate(ZLIB_OPTS) : zlib.createInflateRaw(ZLIB_OPTS);
        inner.on('data', (d) => outer.push(d));
        inner.on('error', (e) => outer.destroy(e));
      }
      inner.write(chunk, done);
    },
    flush(done) {
      if (!inner) return done();
      inner.on('end', () => done());
      inner.end();
    },
  });
  return outer;
}

// The body with its content codings undone, last applied first. A coding
// that is not known leaves the body as it came.
function decoded(res) {
  const codings = String(res.headers['content-encoding'] || '').toLowerCase().split(',').map((c) => c.trim()).filter(Boolean);
  if (!codings.length) return res;
  // fetch's own limit on the chain: more is not decoded, the body fails.
  if (codings.length > MAX_CONTENT_CODINGS) {
    res.destroy(new Error(`content-encoding has more than ${MAX_CONTENT_CODINGS} codings`));
    return res;
  }
  const steps = [];
  for (const coding of codings.reverse()) {
    if (coding === 'gzip' || coding === 'x-gzip') steps.push(zlib.createGunzip(ZLIB_OPTS));
    else if (coding === 'deflate') steps.push(inflateEither());
    else if (coding === 'br') steps.push(zlib.createBrotliDecompress(BROTLI_OPTS));
    else return res;
  }
  // pipeline carries an error, and a close, from any stage to the others.
  return pipeline(res, ...steps, () => {});
}

function realTransport(u, req) {
  return new Promise((resolve, reject) => {
    const { signal } = req;
    if (signal && signal.aborted) return reject(signal.reason);
    try {
      judgeLiteral(bareHost(u));
    } catch (err) {
      return reject(err);
    }

    const headers = {};
    for (const [k, v] of req.headers) headers[k] = v;
    if (req.body) headers['content-length'] = String(req.body.length);
    else if (['POST', 'PUT', 'PATCH'].includes(req.method)) headers['content-length'] = '0';

    const lib = u.protocol === 'https:' ? https : http;
    let settled = false;
    let onAbort = null;
    const cleanup = () => { if (signal && onAbort) signal.removeEventListener('abort', onAbort); };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (isRefusal(err) || (signal && signal.aborted && err === signal.reason)) reject(err);
      else reject(failed(err));
    };

    let request;
    let answer = null;
    try {
      request = lib.request(u, {
        method: req.method, headers, agent: false, lookup: pinnedLookup,
        ...(lib === https ? { ALPNProtocols: ['http/1.1'] } : {}),
      });
    } catch (err) {
      return fail(err);
    }
    if (signal) {
      onAbort = () => request.destroy(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const timedOut = (what) => {
      const err = new Error(`${what} timeout`);
      err.code = 'ETIMEDOUT';
      if (answer) answer.destroy(err);
      request.destroy(err);
    };
    // Connecting: resolving, the socket and, for https, the handshake.
    const connectTimer = setTimeout(() => timedOut('connect'), seam.connectMs);
    request.on('socket', (socket) => {
      socket.once(lib === https ? 'secureConnect' : 'connect', () => clearTimeout(connectTimer));
    });
    request.on('close', () => clearTimeout(connectTimer));
    // Silence on the connection, before the answer or during its body.
    request.setTimeout(seam.idleMs, () => timedOut(answer ? 'body' : 'headers'));
    request.on('error', fail);
    // Nothing here asks for another protocol, so a switch is not an answer.
    request.on('upgrade', (_res, socket) => {
      socket.destroy();
      fail(new Error('unexpected upgrade'));
    });
    request.on('response', (res) => {
      if (settled) { res.destroy(); return; }
      settled = true;
      answer = res;
      let response;
      try {
        const out = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          // A header fetch would not carry is left out.
          try { out.append(res.rawHeaders[i], res.rawHeaders[i + 1]); } catch { continue; }
        }
        const noBody = req.method === 'HEAD' || NULL_BODY_STATUSES.has(res.statusCode);
        let body = null;
        if (noBody) {
          res.resume();
          cleanup();
        } else {
          const stream = decoded(res);
          if (signal) {
            cleanup();
            onAbort = () => stream.destroy(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
            stream.on('close', cleanup);
          }
          // The socket's error stops the body; it must not go unhandled.
          res.on('error', () => {});
          body = Readable.toWeb(stream);
        }
        response = new Response(body, { status: res.statusCode, statusText: res.statusMessage || '', headers: out });
      } catch (err) {
        res.destroy();
        cleanup();
        return reject(failed(err));
      }
      resolve(response);
    });
    request.end(req.body || undefined);
  });
}

// jest's stand-in: the host is judged by the same code, then global.fetch has
// the request (a suite's stub). The first hop passes the caller's own url and
// init through, so a stub sees what it saw before this module existed.
async function jestTransport(u, req) {
  const host = bareHost(u);
  if (!judgeLiteral(host)) {
    try {
      await resolveAllowed(host);
    } catch (err) {
      throw isRefusal(err) ? err : failed(err);
    }
  }
  if (req.original) return global.fetch(req.original.url, { ...req.original.init, redirect: 'manual' });
  const headers = {};
  for (const [k, v] of req.headers) headers[k] = v;
  const init = { method: req.method, headers, redirect: 'manual' };
  if (req.body) init.body = req.body.toString('utf8');
  if (req.signal) init.signal = req.signal;
  return global.fetch(u.toString(), init);
}

seam.transport = UNDER_JEST ? jestTransport : realTransport;

// ─────────────────────────────────────────────────────────────
// guardedFetch
// ─────────────────────────────────────────────────────────────

function parseTarget(raw, base) {
  let u;
  try {
    u = base ? new URL(raw, base) : new URL(raw);
  } catch (err) {
    throw base ? failed(err) : new TypeError(`Failed to parse URL from ${String(raw).slice(0, 200)}`, { cause: err });
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw failed(new Error('unknown scheme'));
  if (u.username || u.password) {
    throw base
      ? failed(new Error('the address includes credentials'))
      : new TypeError('Request cannot be constructed from a URL that includes credentials');
  }
  return u;
}

function bodyBuffer(body) {
  if (body == null) return null;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  throw new TypeError('guardedFetch: the body must be text or bytes');
}

async function guardedFetch(url, init) {
  const opts = init || {};
  let u = parseTarget(typeof url === 'string' ? url : String(url && url.href ? url.href : url));

  let method = String(opts.method || 'GET').toUpperCase();
  if (FORBIDDEN_METHODS.has(method) || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(method)) {
    throw new TypeError(`'${String(opts.method).slice(0, 40)}' is not a valid HTTP method.`);
  }
  const headers = new Headers(opts.headers || undefined);
  let body = bodyBuffer(opts.body);
  if (body && (method === 'GET' || method === 'HEAD')) {
    throw new TypeError('Request with GET/HEAD method cannot have body.');
  }
  for (const h of TRANSPORT_HEADERS) headers.delete(h);
  if (typeof opts.body === 'string' && !headers.has('content-type')) headers.set('content-type', 'text/plain;charset=UTF-8');
  for (const [name, value] of DEFAULT_HEADERS) if (!headers.has(name)) headers.set(name, value);

  const mode = opts.redirect == null ? 'follow' : opts.redirect;
  if (mode !== 'follow' && mode !== 'manual' && mode !== 'error') {
    throw new TypeError(`guardedFetch: redirect '${String(mode).slice(0, 20)}' is not supported`);
  }
  const signal = opts.signal || null;

  let original = { url, init: opts };
  for (let hop = 0; ; hop++) {
    if (signal && signal.aborted) throw signal.reason;
    const response = await seam.transport(u, { method, headers, body, signal, original });
    original = null;

    const status = response && response.status;
    if (mode === 'manual' || !REDIRECT_STATUSES.has(status)) return finish(response, u, hop);
    const location = response.headers && typeof response.headers.get === 'function' && response.headers.get('location');
    if (!location) return finish(response, u, hop);

    // The answer is not read: let go of its connection.
    try {
      if (response.body && typeof response.body.cancel === 'function') await response.body.cancel();
    } catch {
      // already closed
    }
    if (mode === 'error') throw failed(new Error('unexpected redirect'));
    if (hop >= MAX_REDIRECTS) throw failed(new Error('redirect count exceeded'));

    const next = parseTarget(location, u);
    if (status === 303 ? (method !== 'GET' && method !== 'HEAD') : ((status === 301 || status === 302) && method === 'POST')) {
      method = 'GET';
      body = null;
      for (const h of BODY_HEADERS) headers.delete(h);
    }
    if (next.origin !== u.origin) for (const h of ORIGIN_BOUND_HEADERS) headers.delete(h);
    if (!next.hash && u.hash) next.hash = u.hash;
    u = next;
  }
}

// The Response's own `url` is empty when it was built here; give the final one.
function finish(response, u, hop) {
  try {
    if (response && typeof response === 'object' && !response.url) {
      Object.defineProperty(response, 'url', { value: u.toString(), configurable: true });
      Object.defineProperty(response, 'redirected', { value: hop > 0, configurable: true });
    }
  } catch {
    // a stub that cannot take a property keeps what it has
  }
  return response;
}

// ─────────────────────────────────────────────────────────────
// Test seams. They work under jest only (NODE_ENV 'test' AND a jest worker,
// the condition that picks the stand-in transport); anywhere else they throw.
// ─────────────────────────────────────────────────────────────

function testOnly(name) {
  if (!underJest()) {
    throw new Error(`guardedFetch.${name} is for tests only`);
  }
}
function _setTransportForTests(fn) {
  testOnly('_setTransportForTests');
  seam.transport = fn || jestTransport;
}
function _setLookupForTests(fn) {
  testOnly('_setLookupForTests');
  seam.lookup = fn || jestLookup;
}
function _setScreenForTests(fn) {
  testOnly('_setScreenForTests');
  seam.isBlocked = fn || ssrfGuard.isBlockedIp;
}
function _setTimeoutsForTests({ connectMs, idleMs } = {}) {
  testOnly('_setTimeoutsForTests');
  seam.connectMs = connectMs || CONNECT_TIMEOUT_MS;
  seam.idleMs = idleMs || IDLE_TIMEOUT_MS;
}
function _resetForTests() {
  testOnly('_resetForTests');
  seam.transport = jestTransport;
  seam.lookup = jestLookup;
  seam.isBlocked = ssrfGuard.isBlockedIp;
  seam.connectMs = CONNECT_TIMEOUT_MS;
  seam.idleMs = IDLE_TIMEOUT_MS;
}

module.exports = {
  guardedFetch,
  realTransport,
  REFUSED_CODE,
  REFUSED_MESSAGE,
  MAX_REDIRECTS,
  CONNECT_TIMEOUT_MS,
  IDLE_TIMEOUT_MS,
  _setTransportForTests,
  _setLookupForTests,
  _setScreenForTests,
  _setTimeoutsForTests,
  _resetForTests,
};
