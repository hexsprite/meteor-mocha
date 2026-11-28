/**
 * Idle auto-exit for the test daemon. Idle means no /test/run request for the
 * window; file-change rebuilds never call touch(), so they do not extend it.
 * Kept free of Meteor imports so it unit-tests with an injected clock.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

export const DEFAULT_IDLE_TIMEOUT_MS = 60 * 60 * 1000;
/** setTimeout substitutes 1ms for any delay above 2^31-1, so longer windows are invalid. */
export const MAX_IDLE_TIMEOUT_MS = 2 ** 31 - 1;

/** TEST_DAEMON_IDLE_TIMEOUT_MS: milliseconds; 0 disables; unset, invalid or above MAX_IDLE_TIMEOUT_MS uses the default. */
export function parseIdleTimeoutMs(env) {
  const raw = env.TEST_DAEMON_IDLE_TIMEOUT_MS;
  if (raw === undefined || raw === '') return DEFAULT_IDLE_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_IDLE_TIMEOUT_MS ? parsed : DEFAULT_IDLE_TIMEOUT_MS;
}

/**
 * @param {Object}   opts
 * @param {number}   opts.timeoutMs - window; <= 0 disables the timer.
 * @param {Function} opts.onIdle
 * @param {number}   [opts.initialElapsedMs] - idle time already spent before this process started.
 * @param {Function} [opts.onTouch] - called when a real run resets the window.
 * @param {Function} [opts.isBusy]  - true while a run is in flight; the timer re-arms instead of firing.
 */
export function createIdleTimer({
  timeoutMs,
  initialElapsedMs = 0,
  onTouch = () => {},
  onIdle,
  isBusy = () => false,
  setTimer = (fn, ms) => {
    const handle = setTimeout(fn, ms);
    if (typeof handle.unref === 'function') handle.unref();
    return handle;
  },
  clearTimer = clearTimeout,
}) {
  let handle = null;

  const stop = () => {
    if (handle !== null) clearTimer(handle);
    handle = null;
  };

  const arm = (delayMs) => {
    stop();
    if (!(timeoutMs > 0)) return;
    handle = setTimer(() => {
      handle = null;
      if (isBusy()) {
        touch();
        return;
      }
      onIdle();
    }, delayMs);
  };

  const touch = () => {
    onTouch();
    arm(timeoutMs);
  };

  const start = () => arm(Math.max(0, timeoutMs - initialElapsedMs));

  return { touch, start, stop };
}

/**
 * The process group to SIGTERM so the daemon's mongod and rspack watchers die
 * with it, or null. startDaemon spawns the daemon wrapper `detached`, so every
 * descendant shares its group; a group led by anything else (a shell running
 * the daemon in the foreground) must never be signalled.
 */
export function resolveReapGroup({ pid, getGroupId, getCommandLine }) {
  const groupId = getGroupId(pid);
  if (groupId == null) return null;
  const leaderCommand = getCommandLine(groupId);
  return typeof leaderCommand === 'string' && leaderCommand.includes('test:daemon')
    ? groupId
    : null;
}

export const IDLE_STATE_ENV = 'METEOR_MOCHA_IDLE_STATE';

/** One private directory per daemon launch (mode 0700), so a reused PID or a planted symlink cannot reach the state. */
export function createIdleStateDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'meteor-mocha-idle-'));
}

/**
 * Last-activity file for this daemon launch, shared by the Meteor restarts the
 * launcher spawns. null when no launcher supplied one: a restart then gets a fresh window.
 */
export function idleStateFile(env = process.env) {
  const dir = env[IDLE_STATE_ENV];
  return dir ? path.join(dir, 'idle.json') : null;
}

export function writeLastActivity(file, now = Date.now()) {
  if (!file) return;
  try {
    fs.writeFileSync(file, JSON.stringify({ lastActivityMs: now }));
  } catch {
    // Persistence is best effort; a restart then gets a fresh window.
  }
}

/** Milliseconds idle already spent by earlier server processes; 0 when unknown. */
export function readElapsedIdleMs(file, now = Date.now()) {
  if (!file) return 0;
  try {
    const { lastActivityMs } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Number.isFinite(lastActivityMs) ? Math.max(0, now - lastActivityMs) : 0;
  } catch {
    return 0;
  }
}
