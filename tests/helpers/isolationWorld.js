// tests/helpers/isolationWorld.js
//
/**
 * The driver of tests/tenantIsolation.mysql.test.js (tenancy S6a): it starts
 * tests/helpers/isolationServer.js — the real server.js in a child process —
 * and talks to it the two ways the suite needs: HTTP on loopback, the way the
 * front door reaches the origin, and the child's IPC control channel.
 *
 * It opens no database connection and reads no environment: the suite hands
 * it every value. Every wait is bounded.
 *
 *   start({ env, cwd })            → world; rejects if the child does not listen in time
 *   world.call(host, method, path, { headers, body, door })
 *        one request to 127.0.0.1:<port>. door:true (default) sends it as the
 *        front door does — the shared secret in x-yc-front-door and the name
 *        the visitor asked for in x-original-host; the raw Host is the
 *        origin's own. door:false sends `host` as the raw Host and no secret.
 *        → { status, headers, text, json }
 *   world.op(name, args)           one control-channel call → its value, or throws { code, … }
 *   world.log()                    every line the child has printed
 *   world.stop()                   SIGTERM, then SIGKILL; resolves when it is gone
 */
'use strict';

const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const CHILD = path.join(__dirname, 'isolationServer.js');
const ORIGIN_HOST = 'origin.internal.example.test';

function start({ env, cwd, bootMs = 90000 }) {
  return new Promise((resolve, reject) => {
    const lines = [];
    const child = spawn(process.execPath, [CHILD], { env, cwd, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const waiting = new Map();
    let seq = 0;
    let exited = null;
    let settled = false;
    const keep = (chunk) => { for (const l of String(chunk).split('\n')) if (l) lines.push(l); };
    child.stdout.on('data', (c) => { keep(c); if (!settled && /Server is running on port/.test(String(c))) { settled = true; clearTimeout(timer); resolve(world); } });
    child.stderr.on('data', keep);
    child.on('message', (m) => { const w = waiting.get(m && m.id); if (!w) return; waiting.delete(m.id); clearTimeout(w.timer); if (m.ok) w.resolve(m.value); else w.reject(Object.assign(new Error(m.error.message), m.error)); });
    child.on('exit', (code, signal) => {
      exited = { code, signal };
      for (const w of waiting.values()) { clearTimeout(w.timer); w.reject(new Error('the server process exited')); }
      waiting.clear();
      if (!settled) { settled = true; clearTimeout(timer); reject(new Error(`the server process exited before it listened (${code}/${signal}):\n${lines.slice(-40).join('\n')}`)); }
    });
    const timer = setTimeout(() => { if (settled) return; settled = true; child.kill('SIGKILL'); reject(new Error(`the server did not listen within ${bootMs} ms:\n${lines.slice(-40).join('\n')}`)); }, bootMs);

    const port = Number(env.PORT);
    const world = {
      pid: child.pid,
      port,
      log: () => lines.slice(),
      exited: () => exited,
      call(host, method, urlPath, { headers = {}, body, door = true, timeoutMs = 30000, via = '127.0.0.1' } = {}) {
        return new Promise((res, rej) => {
          const payload = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
          const h = { ...headers };
          if (door) { h.host = ORIGIN_HOST; h['x-yc-front-door'] = env.FRONT_DOOR_SECRET; h['x-original-host'] = host; } else h.host = host;
          if (payload !== null) { if (!h['content-type']) h['content-type'] = 'application/json'; h['content-length'] = Buffer.byteLength(payload); }
          const req = http.request({ host: via, port, method, path: urlPath, headers: h, timeout: timeoutMs, agent: false }, (r) => {
            let text = '';
            r.setEncoding('utf8');
            r.on('data', (d) => { text += d; });
            r.on('end', () => { let json = null; try { json = JSON.parse(text); } catch (_) { /* not JSON */ } res({ status: r.statusCode, headers: r.headers, text, json }); });
          });
          req.on('timeout', () => req.destroy(new Error(`no answer within ${timeoutMs} ms: ${method} ${urlPath}`)));
          req.on('error', rej);
          req.end(payload === null ? undefined : payload);
        });
      },
      op(name, args = {}, timeoutMs = 60000) {
        return new Promise((res, rej) => {
          if (exited) return rej(new Error('the server process has exited'));
          const id = ++seq;
          const t = setTimeout(() => { waiting.delete(id); rej(new Error(`control call ${name} did not answer within ${timeoutMs} ms`)); }, timeoutMs);
          waiting.set(id, { resolve: res, reject: rej, timer: t });
          child.send({ id, op: name, args });
        });
      },
      stop() {
        return new Promise((res) => {
          if (exited) return res(exited);
          const hard = setTimeout(() => child.kill('SIGKILL'), 5000);
          child.once('exit', () => { clearTimeout(hard); res(exited); });
          child.kill('SIGTERM');
        });
      },
    };
  });
}

/** A free loopback port: bound, read, released. */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = require('net').createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/** fn() until it answers something truthy, every `everyMs`, for at most `forMs`; then throws with the last answer. */
async function eventually(fn, { forMs = 20000, everyMs = 250, what = 'the condition' } = {}) {
  const until = Date.now() + forMs;
  let last;
  for (;;) {
    last = await fn();
    if (last) return last;
    if (Date.now() >= until) throw new Error(`${what} did not hold within ${forMs} ms`);
    await new Promise((r) => { setTimeout(r, everyMs); });
  }
}

module.exports = { start, freePort, eventually, ORIGIN_HOST };
