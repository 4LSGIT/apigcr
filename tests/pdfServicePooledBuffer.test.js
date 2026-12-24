// tests/pdfServicePooledBuffer.test.js
//
// services/pdfService.parsePdf on SMALL PDFs (under half of node's Buffer pool
// size — 32 KB on node 24), the class the bundled pdf.js misreads when it is
// handed a Buffer:
//
//   - the engine clones its input with the input's own constructor, so a small
//     Buffer's clone is carved from node's shared pool, at a non-zero offset
//     into the pool slab;
//   - it then opens its object streams on the clone's whole ArrayBuffer and
//     drops the view's byteOffset, so every object is read from the START of
//     the slab instead of from the file.
//
// What sits at the start of the slab decides the outcome: junk gives "bad XRef
// entry" on a valid file (how it was found, on a one-page court notice,
// 2026-12-24); ANOTHER small PDF gives that other document's text, silently.
// The second is the case pinned here because it is the dangerous one and it is
// deterministic. The PDFs are generated; nothing here is production data.
//
// The first test is the CONTROL: it shows the raw library still misreads in
// the state the second test sets up, so the second cannot pass for a wrong
// reason. If the control starts failing, the library was fixed or the pool
// changed — rebuild the setup or retire the workaround; do not delete the
// control alone.

'use strict';

const { PDFDocument, StandardFonts } = require('pdf-lib');
const pdfParse = require('pdf-parse');
const pdfService = require('../services/pdfService');

const TEXT_A = 'Notice for debtor ALPHA';
const TEXT_B = 'Notice for debtor BRAVO';

async function smallPdf(text) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([400, 200]).drawText(text, { x: 20, y: 100, size: 14, font });
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

/**
 * Put document A's bytes at the START of a pool slab — where the engine will
 * look for the objects of the next small Buffer it is given. Pooled chunks are
 * taken until one opens a new slab (offset 0); the loop is bounded and the
 * offset asserted, so a pool that behaves differently fails here, by name.
 */
function plantA(a) {
  let chunk = null;
  for (let i = 0; i < 200 && !(chunk && chunk.byteOffset === 0); i++) chunk = Buffer.allocUnsafe(a.length);
  expect(chunk.byteOffset).toBe(0);
  expect(chunk.buffer.byteLength).toBe(Buffer.poolSize);       // a pooled chunk, not a private allocation
  a.copy(chunk);
  return chunk;                                                 // held by the caller so the slab stays the current one
}

let a, b;
beforeAll(async () => {
  a = await smallPdf(TEXT_A);
  b = await smallPdf(TEXT_B);
  for (const x of [a, b]) expect(x.length).toBeLessThan(Buffer.poolSize >>> 1);   // small enough to be pooled
  await pdfParse(new Uint8Array(a), {});           // load the engine before the pool is arranged
});

test('control: the raw library, given a small Buffer, does not return that document\'s text', async () => {
  const held = plantA(a);
  // it answers with A's text, or throws when the slab holds something else — never B's
  const got = await pdfParse(b, {}).then((r) => r.text, (e) => `threw: ${e && e.message}`);
  expect(got).not.toContain(TEXT_B);
  expect(held.length).toBe(a.length);
});

test('parsePdf returns the document it was given, in the same pool state', async () => {
  const held = plantA(a);
  const r = await pdfService.parsePdf(b, {});
  expect(r.text).toContain(TEXT_B);
  expect(r.text).not.toContain(TEXT_A);
  expect(r.totalPages).toBe(1);
  expect(held.length).toBe(a.length);
});

test('parsePdf leaves the caller\'s buffer untouched', async () => {
  const before = Buffer.from(b);
  plantA(a);
  await pdfService.parsePdf(b, {});
  expect(b.equals(before)).toBe(true);
});
