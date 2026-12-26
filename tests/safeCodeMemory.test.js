'use strict';
// The safe-mode engine's memory ceiling (lib/safeCodeRunner.js). The engine's
// own limit (`setMemoryLimit`) does not bound every allocation, so the ceiling
// is the WebAssembly memory it is instantiated on. These tests read that
// memory's real size after a body has tried to outgrow it.
//
// Every body here stops by itself at 300 blocks (~240MB of guest data), far
// past the ceiling and far below what would trouble the machine: with the
// ceiling gone a test FAILS on the size it reads, it does not take the worker
// down with it.
const path = require('path');
const { execFile } = require('child_process');
const runner = require(path.join(__dirname, '..', 'lib', 'safeCodeRunner'));
const { executeJob } = require(path.join(__dirname, '..', 'lib', 'job_executor'));

// The engine cannot load in jest's own process, and a claim about the real
// engine belongs in a plain node process anyway: each test runs its calls in
// tests/helpers/safeCodeMemoryProbe.js. The wait is bounded.
const PROBE = path.join(__dirname, 'helpers', 'safeCodeMemoryProbe.js');
const probe = (calls) => new Promise((resolve, reject) => {
  const child = execFile(process.execPath, [PROBE],
    { timeout: 25000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, env: {} },
    (err, stdout, stderr) => (err ? reject(new Error(`probe failed: ${err.message}\n${stderr}`)) : resolve(JSON.parse(stdout))));
  child.stdin.on('error', () => {}); // a probe that died early is reported by the callback
  child.stdin.end(JSON.stringify(calls));
});
const run = (code, inputJson = '{}') => ({ fn: 'run', args: { code, inputJson, timeout: 20000 } });

const CEILING = runner.SAFE_MEMORY_BYTES;
const BLOCKS = 300;
// One block is 100,000 array slots (~0.8MB); returns how many were held.
const GREEDY = `
  var a = [], e = '';
  try { while (a.length < ${BLOCKS}) a.push(new Array(100000).fill(a.length)); }
  catch (x) { e = String(x && x.message); }
  var n = a.length; a = null;
  ({ blocks: n, error: e })
`;
const BODIES = {
  'filled arrays': GREEDY,
  'long strings': GREEDY.replace('new Array(100000).fill(a.length)', '"x".repeat(1000000) + a.length'),
  'typed arrays': GREEDY.replace('new Array(100000).fill(a.length)', 'new Uint8Array(1000000)'),
};

const valueOf = (r) => JSON.parse(r.valueJson);

describe('safe-mode engine memory ceiling', () => {
  test('the ceiling is 64MB and the engine runs on a memory that cannot grow past it', async () => {
    expect(CEILING).toBe(64 * 1024 * 1024);
    const p = await probe([]);
    expect(p.ceiling).toBe(CEILING);
    expect(p.sameEngine).toBe(true);
    expect(p.startBytes).toBeLessThanOrEqual(CEILING);
    // Growing it one page past the ceiling is refused by the memory itself.
    expect(p.growPastCeiling).toBe('refused');
  }, 30000);

  test.each(Object.keys(BODIES))('a body that keeps allocating %s is stopped under the ceiling', async (name) => {
    const { calls: [c] } = await probe([run(BODIES[name])]);
    expect(c.engineBytes).toBeLessThanOrEqual(CEILING);
    expect(c.result.ok).toBe(true);
    const v = valueOf(c.result);
    expect(v.error).toMatch(/out of memory/i);
    expect(v.blocks).toBeGreaterThan(0);
    expect(v.blocks).toBeLessThan(BLOCKS);
  }, 30000);

  test('one allocation larger than the ceiling fails as out of memory', async () => {
    const { calls: [c] } = await probe([run('"x".repeat(500000000).length')]);
    expect(c.result.ok).toBe(false);
    expect(c.result.message).toMatch(/memory/i);
    expect(c.engineBytes).toBeLessThanOrEqual(CEILING);
  }, 30000);

  test('a body that does not catch the failure fails the step, and the next run is unaffected', async () => {
    const { calls: [bomb, next] } = await probe([
      run(`var a = []; while (a.length < ${BLOCKS}) a.push(new Array(100000).fill(1)); a.length`),
      run('input.n + 1', '{"n":41}')]);
    expect(bomb.result.ok).toBe(false);
    expect(bomb.result.message).toMatch(/out of memory/i);
    expect(next.result).toMatchObject({ ok: true });
    expect(valueOf(next.result)).toBe(42);
    expect(next.engineBytes).toBeLessThanOrEqual(CEILING);
  }, 30000);

  test('a batch: each input meets the same ceiling and an ordinary input after a greedy one still runs', async () => {
    const { calls: [c] } = await probe([{ fn: 'runBatch', args: {
      code: `if (input.greedy) { ${GREEDY} } else { ({ blocks: 0, error: '' }) }`,
      inputJsons: ['{"greedy":true}', '{"greedy":false}', '{"greedy":true}'], timeout: 20000, budget: 20000 } }]);
    const got = c.result.batch.map((r) => (r.ok ? valueOf(r) : r));
    expect(got[0].error).toMatch(/out of memory/i);
    expect(got[1]).toEqual({ blocks: 0, error: '' });
    expect(got[2].error).toMatch(/out of memory/i);
    expect(got[2].blocks).toBeLessThan(BLOCKS);
    expect(c.engineBytes).toBeLessThanOrEqual(CEILING);
  }, 30000);

  test('input and code too large together are refused by name before anything runs', async () => {
    const big = JSON.stringify({ s: 'x'.repeat(runner.SAFE_SOURCE_BYTES) });
    const multi = JSON.stringify({ s: '\u00e9'.repeat(runner.SAFE_SOURCE_BYTES / 2) }); // 2 bytes a character
    const { calls: [a, b, c] } = await probe([
      { fn: 'run', args: { code: '1', inputJson: big, timeout: 20000 } },
      { fn: 'run', args: { code: '1', inputJson: multi, timeout: 20000 } },
      run('input.s.length', JSON.stringify({ s: 'x'.repeat(1024 * 1024) }))]);
    for (const r of [a.result, b.result]) {
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/too large together \(1[67]MB; the limit is 16MB\)/);
    }
    expect(valueOf(c.result)).toBe(1024 * 1024);
  }, 30000);

  test('unbounded recursion is a stack overflow the body can catch, and the next run is unaffected', async () => {
    const { calls: [caught, uncaught, next] } = await probe([
      run('function f(n) { return f(n + 1) + 1; } var e = ""; try { f(0); } catch (x) { e = String(x && x.message); } e'),
      run('function f(n) { return f(n + 1) + 1; } f(0)'),
      run('function d(n) { return n ? d(n - 1) + 1 : 0; } d(200) + input.n', '{"n":1}')]);
    expect(valueOf(caught.result)).toMatch(/stack overflow/i);
    expect(uncaught.result.ok).toBe(false);
    expect(uncaught.result.message).toMatch(/stack overflow/i);
    expect(valueOf(next.result)).toBe(201);
  }, 30000);

  test('through the real child: a safe step that keeps allocating is stopped under the ceiling', async () => {
    const got = await executeJob({ id: 'safe-mem',
      data: { type: 'custom_code', code_mode: 'safe', code: GREEDY, timeout_ms: 20000 } });
    expect(got.error).toMatch(/out of memory/i);
    expect(got.blocks).toBeLessThan(BLOCKS);
  }, 30000);
});
