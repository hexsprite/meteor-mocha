// Unit tests for the daemon idle-exit timer (fo-idvpw).
//
// Symptom: healthy test daemons ran forever and piled up across worktrees
// (18 processes at 7-9h old; load 150 on 10 cores). Idle means no /test/run
// request for the window; a file-change rebuild must not count.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createIdleStateDir,
  createIdleTimer,
  idleStateFile,
  MAX_IDLE_TIMEOUT_MS,
  parseIdleTimeoutMs,
  readElapsedIdleMs,
  resolveReapGroup,
  writeLastActivity,
  DEFAULT_IDLE_TIMEOUT_MS,
} from '../../package/idleShutdown.js';

// Injected clock: timers fire only when advance() passes their deadline.
function makeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, t]) => t.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = due[1].at;
        timers.delete(due[0]);
        due[1].fn();
      }
      now = target;
    },
  };
}

test('calls onIdle once when no run request arrives for the window', () => {
  const clock = makeClock();
  let idle = 0;
  const timer = createIdleTimer({ timeoutMs: 1000, onIdle: () => idle++, ...clock });
  timer.touch();
  clock.advance(999);
  assert.equal(idle, 0);
  clock.advance(1);
  assert.equal(idle, 1);
  clock.advance(10_000);
  assert.equal(idle, 1);
});

test('a run request mid-window resets the timer', () => {
  const clock = makeClock();
  let idle = 0;
  const timer = createIdleTimer({ timeoutMs: 1000, onIdle: () => idle++, ...clock });
  timer.touch();
  clock.advance(800);
  timer.touch();
  clock.advance(800);
  assert.equal(idle, 0);
  clock.advance(200);
  assert.equal(idle, 1);
});

test('activity that never calls touch (a file-change rebuild) does not extend the window', () => {
  const clock = makeClock();
  let idle = 0;
  const timer = createIdleTimer({ timeoutMs: 1000, onIdle: () => idle++, ...clock });
  timer.touch();
  clock.advance(500);
  // A rebuild happens here; only /test/run calls touch(), so nothing resets.
  clock.advance(500);
  assert.equal(idle, 1);
});

test('stays alive while a run is in flight and re-arms for a full window afterwards', () => {
  const clock = makeClock();
  let idle = 0;
  let busy = true;
  const timer = createIdleTimer({
    timeoutMs: 1000,
    onIdle: () => idle++,
    isBusy: () => busy,
    ...clock,
  });
  timer.touch();
  clock.advance(1000);
  assert.equal(idle, 0);
  busy = false;
  clock.advance(999);
  assert.equal(idle, 0);
  clock.advance(1);
  assert.equal(idle, 1);
});

test('stop() cancels a pending idle exit', () => {
  const clock = makeClock();
  let idle = 0;
  const timer = createIdleTimer({ timeoutMs: 1000, onIdle: () => idle++, ...clock });
  timer.touch();
  timer.stop();
  clock.advance(5000);
  assert.equal(idle, 0);
});

test('a non-positive timeout disables the timer', () => {
  const clock = makeClock();
  let idle = 0;
  const timer = createIdleTimer({ timeoutMs: 0, onIdle: () => idle++, ...clock });
  timer.touch();
  clock.advance(1e9);
  assert.equal(idle, 0);
});

test('parseIdleTimeoutMs reads TEST_DAEMON_IDLE_TIMEOUT_MS with a documented default', () => {
  assert.equal(DEFAULT_IDLE_TIMEOUT_MS, 60 * 60 * 1000);
  assert.equal(parseIdleTimeoutMs({}), DEFAULT_IDLE_TIMEOUT_MS);
  assert.equal(parseIdleTimeoutMs({ TEST_DAEMON_IDLE_TIMEOUT_MS: '' }), DEFAULT_IDLE_TIMEOUT_MS);
  assert.equal(parseIdleTimeoutMs({ TEST_DAEMON_IDLE_TIMEOUT_MS: '5000' }), 5000);
  assert.equal(parseIdleTimeoutMs({ TEST_DAEMON_IDLE_TIMEOUT_MS: '0' }), 0);
  assert.equal(parseIdleTimeoutMs({ TEST_DAEMON_IDLE_TIMEOUT_MS: 'abc' }), DEFAULT_IDLE_TIMEOUT_MS);
  assert.equal(parseIdleTimeoutMs({ TEST_DAEMON_IDLE_TIMEOUT_MS: '-5' }), DEFAULT_IDLE_TIMEOUT_MS);
});

test('resolveReapGroup targets the process group only when its leader is the daemon wrapper', () => {
  const daemon = resolveReapGroup({
    pid: 200,
    getGroupId: () => 100,
    getCommandLine: (pid) => (pid === 100 ? 'npm run test:daemon' : null),
  });
  assert.equal(daemon, 100);
});

test('resolveReapGroup refuses a group led by something else (a foreground shell run)', () => {
  assert.equal(
    resolveReapGroup({
      pid: 200,
      getGroupId: () => 100,
      getCommandLine: () => '-bash',
    }),
    null,
  );
  assert.equal(
    resolveReapGroup({ pid: 200, getGroupId: () => null, getCommandLine: () => null }),
    null,
  );
});

test('a timeout above the Node timer limit falls back to the default instead of firing at once', () => {
  // 30 days: setTimeout would substitute a 1ms delay and the daemon would exit immediately.
  const thirtyDays = 30 * 24 * 60 * 60 * 1000;
  assert.ok(thirtyDays > MAX_IDLE_TIMEOUT_MS);
  assert.equal(parseIdleTimeoutMs({ TEST_DAEMON_IDLE_TIMEOUT_MS: String(thirtyDays) }), DEFAULT_IDLE_TIMEOUT_MS);
  assert.equal(
    parseIdleTimeoutMs({ TEST_DAEMON_IDLE_TIMEOUT_MS: String(MAX_IDLE_TIMEOUT_MS) }),
    MAX_IDLE_TIMEOUT_MS,
  );
});

test('a restarted server keeps the idle deadline of the process it replaced', () => {
  // Symptom: every hot reload gave an unused daemon a fresh window, so edits kept it alive forever.
  const clock = makeClock();
  let idled = 0;
  const timer = createIdleTimer({
    timeoutMs: 1000,
    initialElapsedMs: 700,
    onIdle: () => idled++,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  timer.start();
  clock.advance(299);
  assert.equal(idled, 0);
  clock.advance(1);
  assert.equal(idled, 1);
});

test('last activity persists across processes and a missing file reads as no elapsed time', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'idle-')), 'state.json');
  assert.equal(readElapsedIdleMs(file, 5000), 0);
  writeLastActivity(file, 1000);
  assert.equal(readElapsedIdleMs(file, 5000), 4000);
});

test('idleStateFile is null without a launch-scoped directory, so no shared-path state exists', () => {
  assert.equal(idleStateFile({}), null);
  assert.equal(readElapsedIdleMs(null), 0);
  writeLastActivity(null);
});

test('idleStateFile lives inside the launch directory, so a new launch inherits no deadline', () => {
  const first = createIdleStateDir();
  const second = createIdleStateDir();
  try {
    assert.notEqual(first, second);
    assert.equal(fs.statSync(first).mode & 0o077, 0);
    const file = idleStateFile({ METEOR_MOCHA_IDLE_STATE: first });
    assert.equal(path.dirname(file), first);
    writeLastActivity(file, 1000);
    assert.equal(readElapsedIdleMs(file, 5000), 4000);
    assert.equal(readElapsedIdleMs(idleStateFile({ METEOR_MOCHA_IDLE_STATE: second }), 5000), 0);
  } finally {
    fs.rmSync(first, { recursive: true, force: true });
    fs.rmSync(second, { recursive: true, force: true });
  }
});
