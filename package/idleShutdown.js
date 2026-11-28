/**
 * Idle auto-exit for the test daemon. Idle means no /test/run request for the
 * window; file-change rebuilds never call touch(), so they do not extend it.
 * Kept free of Meteor imports so it unit-tests with an injected clock.
 */

export const DEFAULT_IDLE_TIMEOUT_MS = 60 * 60 * 1000;

/** TEST_DAEMON_IDLE_TIMEOUT_MS: milliseconds; 0 disables; unset or invalid uses the default. */
export function parseIdleTimeoutMs(env) {
  const raw = env.TEST_DAEMON_IDLE_TIMEOUT_MS;
  if (raw === undefined || raw === '') return DEFAULT_IDLE_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_IDLE_TIMEOUT_MS;
}

/**
 * @param {Object}   opts
 * @param {number}   opts.timeoutMs - window; <= 0 disables the timer.
 * @param {Function} opts.onIdle
 * @param {Function} [opts.isBusy]  - true while a run is in flight; the timer re-arms instead of firing.
 */
export function createIdleTimer({
  timeoutMs,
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

  const touch = () => {
    stop();
    if (!(timeoutMs > 0)) return;
    handle = setTimer(() => {
      handle = null;
      if (isBusy()) {
        touch();
        return;
      }
      onIdle();
    }, timeoutMs);
  };

  return { touch, stop };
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
