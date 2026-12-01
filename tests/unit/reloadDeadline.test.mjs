import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { ensureDaemonFresh, describeStaleness } = require('../../package/bin/test-run');

function fixture() {
  let time = 0;
  const entry = {
    bundle: 'app-test/server', state: 'ok',
    stamp: { builtAt: 1, newestInputMtime: 1, inputs: [], generation: 'compiled-B' },
  };
  return {
    entry,
    elapsed: () => time,
    options: {
      getHealth: async () => ({ status: 'ready', running: false, generation: 'loaded-A', bundle: entry.bundle }),
      readStamps: () => [entry],
      now: () => time,
      wait: async () => { time += 500; },
      reloadWaitMs: 30000,
    },
  };
}

test('a compiled generation stuck behind ready health fails closed within the reload deadline', async () => {
  // The daemon answers health with the old generation after compilation finishes.
  const f = fixture();
  const verdict = await ensureDaemonFresh(f.options);
  assert.equal(verdict.stale, true);
  assert.equal(verdict.generationMismatch, true);
  assert.equal(verdict.reloadTimedOut, true);
  assert.equal(f.elapsed(), 30000);
  assert.match(describeStaleness(verdict, ''), /stuck reload.*30s/i);
});

test('a generation loaded within the reload deadline is fresh', async () => {
  const f = fixture();
  const verdict = await ensureDaemonFresh({
    ...f.options,
    getHealth: async () => ({ bundle: f.entry.bundle, generation: f.elapsed() < 29000 ? 'loaded-A' : 'compiled-B' }),
  });
  assert.deepEqual(verdict, { stale: false });
});

test('compilation time does not consume the reload deadline', async () => {
  const f = fixture();
  const verdict = await ensureDaemonFresh({
    ...f.options,
    readStamps: () => [{ ...f.entry, state: f.elapsed() < 60000 ? 'building' : 'ok' }],
  });
  assert.equal(verdict.stale, true);
  assert.equal(f.elapsed(), 90000);
});

test('a newer compiled generation gets its own reload window', async () => {
  const f = fixture();
  const verdict = await ensureDaemonFresh({
    ...f.options,
    readStamps: () => [{ ...f.entry, stamp: { ...f.entry.stamp, generation: f.elapsed() < 20000 ? 'compiled-B' : 'compiled-C' } }],
  });
  assert.equal(verdict.reloadTimedOut, true);
  assert.equal(f.elapsed(), 50000);
});

test('a no-op compile stamp refresh cannot extend a stuck reload', async () => {
  const f = fixture();
  const verdict = await ensureDaemonFresh({
    ...f.options,
    readStamps: () => [{ ...f.entry, stamp: { ...f.entry.stamp, builtAt: f.elapsed() } }],
  });
  assert.equal(verdict.reloadTimedOut, true);
  assert.equal(f.elapsed(), 30000);
});

test('a permitted health outage does not consume the reload window', async () => {
  const f = fixture();
  const verdict = await ensureDaemonFresh({
    ...f.options,
    getHealth: async () => {
      const time = f.elapsed();
      if (time > 0 && time < 40000) return null;
      return { bundle: f.entry.bundle, generation: time < 40500 ? 'loaded-A' : 'compiled-B' };
    },
    isDaemonProcessAlive: () => true,
  });
  assert.deepEqual(verdict, { stale: false });
  assert.equal(f.elapsed(), 40500);
});
