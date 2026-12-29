// public/js/yc-upload.js
//
// THE BROWSER'S HALF OF A DIRECT UPLOAD (storage-seam D5c-2c).
//
// POST /api/documents/upload-link answers where a file goes; this sends the
// bytes there — straight to the storage provider, never through this app's
// server — and answers what POST /api/documents/upload-commit needs back.
//
//   YCUpload.send(issued, file, onProgress?) -> Promise<{ keyed, external_id }>
//
// `issued` is the upload-link response, as it came. Two shapes:
//
//   no `method`  (Dropbox)  POST to `link` with Content-Type
//       application/octet-stream — the request public/docReq.html and
//       public/portal/docs.html have always made. Dropbox answers with the new
//       file's metadata; its `id` is `external_id` (undefined when the body did
//       not parse: the bytes are in Dropbox by then, and the commit falls back
//       to the path the ticket signed). Anything but a 200 is a failure.
//
//   `method` + `headers`  (storage that hands out a key)  that method, to
//       `link`, with EXACTLY those headers — they are part of the URL's
//       signature, so one more or one fewer is a refusal — and the file as the
//       body. A file larger than `max_bytes` is refused here, before anything
//       is sent: the provider would refuse it after the whole transfer. Any
//       2xx is success. There is nothing to read from the answer: the ticket
//       already names the object, so `external_id` is undefined and the commit
//       is { ticket } alone.
//
// NO TOKEN IS HANDLED HERE. The request goes to the provider's own URL, which
// is its own permission; no header of this app's sign-in is set, and this file
// never reads the app's session. XMLHttpRequest, not fetch: upload progress.
//
// A plain script (no build step). public/documents.html loads it;
// public/comms.html and public/entityCommunications.html still carry their own
// copy of the Dropbox request.

(function (root) {
  'use strict';

  function sizeText(bytes) {
    var mb = bytes / (1024 * 1024);
    if (mb >= 1024) return (Math.round((mb / 1024) * 10) / 10) + ' GB';
    if (mb >= 1) return (Math.round(mb * 10) / 10) + ' MB';
    return Math.max(1, Math.round(bytes / 1024)) + ' KB';
  }

  function progressOn(xhr, onProgress) {
    xhr.upload.onprogress = function (e) {
      if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
    };
  }

  /** The Dropbox temporary upload link: POST, octet-stream, the id read from the answer. */
  function sendToLink(issued, file, onProgress) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', issued.link);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      progressOn(xhr, onProgress);
      xhr.onload = function () {
        if (xhr.status !== 200) return reject(new Error('Upload failed (' + xhr.status + ')'));
        var meta = null;
        // A 200 with an unparseable body still RESOLVES: the bytes are in
        // Dropbox, and reporting a failure would be a lie.
        try { meta = JSON.parse(xhr.responseText); } catch (_) { /* see above */ }
        resolve({ keyed: false, external_id: (meta && meta.id) || undefined });
      };
      xhr.onerror = function () { reject(new Error('Network error')); };
      xhr.send(file);
    });
  }

  /** A signed URL for one object: the method and the headers are the server's, exactly. */
  function sendSigned(issued, file, onProgress) {
    return new Promise(function (resolve, reject) {
      var headers = issued.headers;
      if (!headers || typeof headers !== 'object') {
        return reject(new Error('the server did not say how to send this file'));
      }
      var max = Number(issued.max_bytes);
      if (max > 0 && file && file.size > max) {
        return reject(new Error('This file is larger than the ' + sizeText(max) + ' upload limit'));
      }
      var xhr = new XMLHttpRequest();
      xhr.open(String(issued.method), issued.link);
      Object.keys(headers).forEach(function (name) {
        xhr.setRequestHeader(name, String(headers[name]));
      });
      progressOn(xhr, onProgress);
      xhr.onload = function () {
        if (xhr.status < 200 || xhr.status > 299) {
          return reject(new Error('Upload failed (' + xhr.status + ')'));
        }
        resolve({ keyed: true, external_id: undefined });
      };
      xhr.onerror = function () { reject(new Error('Network error')); };
      xhr.send(file);
    });
  }

  function send(issued, file, onProgress) {
    if (!issued || !issued.link) {
      return Promise.reject(new Error('the server did not return an upload link'));
    }
    return issued.method ? sendSigned(issued, file, onProgress) : sendToLink(issued, file, onProgress);
  }

  root.YCUpload = { send: send };
})(window);
