'use strict';
// Runs lib/safeCodeRunner.js under plain node for tests/safeCodeMemory.test.js
// (jest's own process cannot load the engine) and prints one JSON line: each
// call's result with the engine memory's real size read straight after it.
// stdin: JSON array of { fn: 'run' | 'runBatch', args }.
const path = require('path');
const runner = require(path.join(__dirname, '..', '..', 'lib', 'safeCodeRunner'));

(async () => {
  const calls = JSON.parse(require('fs').readFileSync(0, 'utf8'));
  const engine = await runner.loadEngine();
  const memory = engine.getWasmMemory();
  const out = { sameEngine: (await runner.loadEngine()) === engine,
    ceiling: runner.SAFE_MEMORY_BYTES, startBytes: memory.buffer.byteLength, calls: [] };
  for (const c of calls) {
    const result = await runner[c.fn](c.args);
    out.calls.push({ result, engineBytes: memory.buffer.byteLength });
  }
  // Last, because a successful grow would change what the calls above met.
  const pages = memory.buffer.byteLength / 65536;
  try { memory.grow(runner.SAFE_MEMORY_BYTES / 65536 - pages + 1); out.growPastCeiling = 'grew'; }
  catch (e) { out.growPastCeiling = e instanceof RangeError ? 'refused' : String(e); }
  process.stdout.write(JSON.stringify(out));
})().catch((e) => { process.stderr.write(String(e && e.stack)); process.exit(1); });
