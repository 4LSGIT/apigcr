(function () {
  'use strict';
  // views/codeBoxFrame/boot.js — the TRUSTED bootstrap of the sealed code frame
  // (lib/codeBoxFrame.js puts it inline in the served document; the response's
  // Content-Security-Policy names this exact text by its hash, and nothing else
  // may run in the frame). It runs no snippet itself: a snippet runs only in
  // the dedicated worker started below, and this realm is thrown away with the
  // frame when the run ends. One run per frame.
  // Speaks to its parent only: ready / workererror / killed.
  var PRELUDE = __PRELUDE_JSON__;
  var LINES_BEFORE = __LINES_BEFORE__;
  var current = null, used = false;
  var W = Worker, B = Blob, mk = URL.createObjectURL.bind(URL), up = parent, post = parent.postMessage.bind(parent);
  addEventListener('message', function (e) {
    if (e.source !== up) return;
    var d = e.data;
    if (!d || typeof d !== 'object') return;
    if (d.t === 'run' && typeof d.code === 'string' && e.ports && e.ports[0]) {
      if (used) return;
      used = true;
      var src = PRELUDE + '\n__boxMain(async function(apiSend, ask, console){\n' + d.code + '\n});\n';
      var w = new W(mk(new B([src + '\nself.onmessage=function(e){if(e.ports&&e.ports[0])__boxPort(e.ports[0]);};'], { type: 'text/javascript' })));
      w.onerror = function (ev) {
        try { ev.preventDefault(); } catch (_) { }
        var line = ev && typeof ev.lineno === 'number' && ev.lineno > LINES_BEFORE ? ev.lineno - LINES_BEFORE : null;
        post({ t: 'workererror', message: String(ev && ev.message).slice(0, 500), line: line }, '*');
      };
      w.postMessage({ t: 'port' }, [e.ports[0]]);
      current = w;
    } else if (d.t === 'kill') {
      if (current) { try { current.terminate(); } catch (_) { } current = null; }
      post({ t: 'killed' }, '*');
    }
  });
  post({ t: 'ready' }, '*');
})();
