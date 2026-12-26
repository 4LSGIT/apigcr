// views/codeBoxFrame/prelude.js — what a sealed snippet is given, INSIDE the
// worker: api(method, path, body), ask(question) and console. This is a
// convenience layer in untrusted territory: the snippet can replace any of it,
// and nothing on the host relies on it. The host (public/js/ycSealedBox.js)
// checks every message for itself.
(function () {
  var port = null, main = null, seq = 0, pending = new Map(), started = false;
  function call(t, extra) {
    return new Promise(function (res, rej) {
      var id = ++seq; pending.set(id, { res: res, rej: rej });
      extra.t = t; extra.id = id;
      try { port.postMessage(extra); } catch (e) { pending.delete(id); rej(e); }
    });
  }
  function text(a) {
    if (typeof a === 'string') return a;
    try { var s = JSON.stringify(a); return s === undefined ? String(a) : s; } catch (_) { try { return String(a); } catch (__) { return '[unprintable]'; } }
  }
  function errorText(e) {
    if (!e || typeof e !== 'object' || typeof e.message !== 'string') return 'Thrown: ' + text(e);
    var out = (e.name || 'Error') + ': ' + e.message;
    if (e.name === 'ApiError') {
      out += '\n' + (e.method || '') + ' ' + (e.path || '') + ' -> HTTP ' + e.status;
      if (e.body) out += '\n' + text(e.body);
    }
    return out;
  }
  function logger(level) {
    return function () {
      var args = Array.prototype.slice.call(arguments);
      try { port.postMessage({ t: 'log', level: level, args: args }); }
      catch (_) { try { port.postMessage({ t: 'log', level: level, args: args.map(text) }); } catch (__) { } }
    };
  }
  function go() {
    if (started) return; started = true;
    port.onmessage = function (e) {
      var d = e.data;
      if (!d || d.t !== 'res') return;
      var p = pending.get(d.id);
      if (!p) return;
      pending.delete(d.id);
      if (d.ok) return p.res(d.value);
      var err = new Error(String(d.error));
      if (d.status != null) { err.name = 'ApiError'; err.status = d.status; err.body = d.body; err.method = d.method; err.path = d.path; }
      p.rej(err);
    };
    port.postMessage({ t: 'started' });
    var api = function (method, path, body) { return call('api', { method: method, path: path, body: body }); };
    var ask = function (q) { return call('ask', { question: String(q) }); };
    var con = {};
    ['log', 'info', 'warn', 'error', 'debug'].forEach(function (k) { con[k] = logger(k); });
    Promise.resolve().then(function () { return main(api, ask, con); }).then(function (v) {
      try { port.postMessage({ t: 'done', ok: true, value: v }); }
      catch (e) { port.postMessage({ t: 'done', ok: false, error: 'The result could not leave the box: ' + (e && e.message) }); }
    }, function (err) { port.postMessage({ t: 'done', ok: false, error: errorText(err) }); });
  }
  self.__boxMain = function (fn) { main = fn; if (port) go(); };
  self.__boxPort = function (p) { if (port) return; port = p; if (main) go(); };
})();
