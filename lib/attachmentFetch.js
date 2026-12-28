// lib/attachmentFetch.js
//
// An attachment named by its address is fetched HERE, by the server, before
// the message is built — through lib/guardedFetch.js, so a private or internal
// address is refused, with a size cap and a time limit. The mail adapters
// (services/adapters/email/gmail.js, smtp.js) then hand nodemailer bytes, and
// set disableUrlAccess so nodemailer fetches nothing itself.

const mimeFuncs = require('nodemailer/lib/mime-funcs');
const { guardedFetch } = require('./guardedFetch');

// The whole fetch, body included. Nothing bounded it before; the largest
// attachment allowed (25 MB) at a slow 4 Mbit/s takes about 50 s.
const ATTACHMENT_FETCH_TIMEOUT_MS = 60000;

const isHttpUrl = (v) => typeof v === 'string' && /^https?:\/\//i.test(v);

// The address nodemailer would fetch for this attachment entry, or null.
function attachmentUrlOf(a) {
  if (!a || typeof a !== 'object') return null;
  if (isHttpUrl(a.path)) return a.path;
  if (isHttpUrl(a.href)) return a.href;
  return null;
}

/**
 * Fetch a URL into a Buffer, aborting if the running total exceeds
 * `maxRawBytes`. Fast-fails via Content-Length header when the server
 * provides it; otherwise streams and counts.
 */
async function fetchAttachmentToBuffer(url, maxRawBytes) {
  let res;
  try {
    // The address came with the request: private and internal ones are refused.
    res = await guardedFetch(url, { signal: AbortSignal.timeout(ATTACHMENT_FETCH_TIMEOUT_MS) });
  } catch (err) {
    throw new Error(`Attachment fetch network error for ${url}: ${err.message}`);
  }
  if (!res.ok) {
    throw new Error(`Attachment fetch failed: HTTP ${res.status} for ${url}`);
  }

  const cl = res.headers.get('content-length');
  if (cl) {
    const n = Number(cl);
    if (Number.isFinite(n) && n > maxRawBytes) {
      // Cancel the body stream so we don't pull bytes we don't need.
      Promise.resolve(res.body && res.body.cancel && res.body.cancel()).catch(() => {});
      throw new Error(
        `Attachment ${url} is ${(n / 1024 / 1024).toFixed(2)} MB raw, ` +
        `exceeds remaining attachment budget of ${(maxRawBytes / 1024 / 1024).toFixed(2)} MB`
      );
    }
  }

  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > maxRawBytes) {
        throw new Error(
          `Attachment ${url} exceeds remaining attachment budget of ` +
          `${(maxRawBytes / 1024 / 1024).toFixed(2)} MB (aborted after ${total} bytes)`
        );
      }
      chunks.push(chunk);
    }
  } catch (err) {
    if (err.message?.includes('exceeds remaining attachment budget')) throw err;
    throw new Error(`Attachment stream error for ${url}: ${err.message}`);
  }

  return Buffer.concat(chunks);
}

// nodemailer names an entry and picks its type from the address when the
// entry does not say (mail-composer getAttachments). The address is about to
// be taken off, so both are written onto the entry first, by the same rules:
// the type from the file name, else from the address; the name from the last
// segment of the address without its query. `filename: false` still means no
// name, and an address with no last segment is left for nodemailer to number.
function keepNameAndType(a) {
  const address = a.path || a.href || '';
  if (!a.contentType) a.contentType = mimeFuncs.detectMimeType(a.filename || address || 'bin');
  if (!a.filename && a.filename !== false) {
    const name = address.split(/[/\\]/).pop().split('?').shift();
    // A name with no extension gets the type's, as nodemailer writes it.
    if (name) a.filename = name.indexOf('.') < 0 ? `${name}.${mimeFuncs.detectExtension(a.contentType)}` : name;
  }
}

// One entry: its address fetched into `content`; the address is taken off, so
// nothing is left for nodemailer to fetch.
async function materializeOne(a, maxRawBytes) {
  const buf = await fetchAttachmentToBuffer(attachmentUrlOf(a), maxRawBytes);
  keepNameAndType(a);
  a.content = buf;
  delete a.path;
  delete a.href;
  delete a.httpHeaders;
  return buf;
}

/**
 * Every entry of a nodemailer attachments list that names an address, fetched
 * in place, within one total of raw bytes.
 */
async function materializeUrlAttachments(list, maxTotalRawBytes) {
  let used = 0;
  for (const a of Array.isArray(list) ? list : []) {
    if (!attachmentUrlOf(a)) continue;
    const buf = await materializeOne(a, maxTotalRawBytes - used);
    used += buf.length;
  }
}

module.exports = {
  ATTACHMENT_FETCH_TIMEOUT_MS,
  attachmentUrlOf,
  fetchAttachmentToBuffer,
  materializeOne,
  materializeUrlAttachments,
};
