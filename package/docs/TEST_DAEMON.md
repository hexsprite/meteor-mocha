# Test Daemon

A persistent Meteor test server that enables fast, on-demand test execution without the ~90 second startup time on each run.

## Quick Start

```bash
# Run tests (auto-starts daemon if needed)
./scripts/test-run

# Run tests matching a pattern
./scripts/test-run Calendar

# Run tests in a specific file
./scripts/test-run imports/api/calendar/FullSync.app-spec.ts

# Daemon management
./scripts/test-run daemon start
./scripts/test-run daemon stop
./scripts/test-run daemon status
./scripts/test-run daemon restart
```

## How It Works

The daemon keeps a Meteor test instance running persistently, with all test suites pre-loaded. When you request a test run:

1. The CLI sends a request to the daemon's HTTP API
2. The daemon resets Mocha's test state (clearing previous results)
3. Tests are filtered by grep pattern and/or file path
4. Results stream back via Server-Sent Events (SSE)
5. The CLI displays output and exits with appropriate code

This avoids the ~90 second cold start for each test run.

## CLI Reference

### Basic Usage

```bash
./scripts/test-run [options] [pattern|filepath...]
./scripts/test-run daemon [start|stop|status|restart]
```

### Options

| Option | Description |
|--------|-------------|
| `-t, --testNamePattern <pattern>` | Filter by test name (can repeat for OR logic) |
| `-g, --grep <pattern>` | Alias for `-t` |
| `-f, --file <path>` | Run tests in specific file |
| `-i, --invert` | Invert pattern match (exclude instead of include) |
| `-w, --watch` | Watch mode: re-run on daemon restart |
| `--json` | Output results as JSON |
| `--llm` | Output compact LLM-friendly summary |
| `-u, --snapshot-update` | Update snapshots (sets SNAPSHOT_UPDATE=1) |
| `-b, --bail` | Stop on first test failure |
| `--no-cache` | Force run, skip cache check |
| `-h, --help` | Show help |

### Examples

```bash
# Run all tests
./scripts/test-run

# Match single pattern
./scripts/test-run Calendar

# Multiple patterns (OR logic)
./scripts/test-run -t Calendar -t sync

# Exclude pattern
./scripts/test-run Calendar -i

# Run specific file (full path)
./scripts/test-run imports/api/calendar/FullSync.app-spec.ts

# Run specific file (partial path)
./scripts/test-run -f FullSync.app-spec.ts

# File + grep filter
./scripts/test-run FullSync.app-spec.ts -t "clears data"

# LLM-friendly summary output
./scripts/test-run --llm
```

### File Path Detection

The CLI auto-detects file paths by looking for test file patterns:
- `.app-spec.`
- `.app-test.`
- `.spec.`
- `.test.`

If an argument contains any of these patterns, it's treated as a file path filter rather than a grep pattern.

## HTTP API

The daemon exposes these endpoints on port 9100 (configurable via `TEST_PORT` env var):

### GET /test/health

Health check endpoint.

**Response:**
```json
{
  "status": "ready",
  "suites": 62,
  "running": false,
  "generation": "sha256-of-compiled-server-assets",
  "bundle": "app-test/server"
}
```

### GET /test/files

Returns a mapping of file paths to their test suite titles.

**Response:**
```json
{
  "imports/api/actions/server/create.app-spec.ts": [
    "actions.create",
    "actions.create with scheduling"
  ],
  "server/api.app-spec.js": [
    "API",
    "API addAction"
  ]
}
```

### GET /test/run

Runs tests with optional filtering. Returns Server-Sent Events stream.

**Query Parameters:**

| Param | Description |
|-------|-------------|
| `grep` | Regex pattern to match test names |
| `file` | File path pattern to filter by |
| `invert` | Set to `1` to invert the grep match |

**Example:**
```bash
curl "http://localhost:9100/test/run?grep=Calendar&invert=0"
```

**SSE Events:**

```
data: {"type": "start", "grep": "Calendar", "invert": false}

data: {"type": "log", "data": "  ✓ creates calendar connection"}

data: {"type": "error", "data": "  ✗ fails on invalid token"}

data: {"type": "done", "failures": 1, "suitesTotal": 62, "testsMatched": 3}
```

The `done` event carries two diagnostic counts:

- `suitesTotal` — top-level suites loaded in the daemon **before** grep
  filtering. A healthy full-app daemon has dozens/hundreds; `0` means the bundle
  came back empty/broken.
- `testsMatched` — tests scheduled to run after grep filtering (Mocha's
  `runner.total`).

### Staleness guard

Before dispatching **any** run, the client asks the build what it compiled, and
refuses to report results when disk is ahead of it.

The build answers through **build stamps**, written by `BuildStampPlugin` in the
app's `rspack.config.js` on every watch rebuild, next to the bundle:

- `<build-context>/<mode>/.build-stamp-server.json` — the last successful
  compile: `builtAt`, `generation`, `newestInputMtime`, `inputCount`, and the `inputs`
  themselves (`compilation.fileDependencies`, project files only).
- `<build-context>/<mode>/.build-state-server.json` — what the compiler is doing
  now: `building`, `ok` or `failed`.

The client stats the recorded inputs. An input now newer than
`newestInputMtime`, or one that has been deleted, means the daemon is serving a
stale suite. So does a named target the build has never read — a brand-new spec
is in no input list until the rebuild that adds it. The client-side stamp is
ignored on purpose: the daemon runs server tests only, and Tailwind's content
glob drags `docs/`, `.beads/` and `.claude/` into the client dependency graph.

The server test bundle carries the same `generation` as the stamp and identifies
its build mode as `bundle`. A run compares only that mode's stamp and waits
for `/test/health` to report its generation before dispatching tests. This
covers the gap between compilation and Meteor's restart. The generation hashes
compiled asset content, so a content-identical rebuild keeps the same value
even though its `builtAt` advances.

An older running daemon that cannot report a generation, or cannot identify its
build mode when multiple stamps exist, is restarted once so the new protocol can
load. If health disappears during a normal Meteor restart, the client waits for
it to return: up to `TEST_DAEMON_RESTART_WAIT_MS` (default 120 s) while the
daemon's process is alive, since a restart can outlast the watch notice, and
only `TEST_DAEMON_WATCH_NOTICE_MS` once the process has exited. A daemon that
remains unavailable is reported, with whether its process is still running,
instead of being treated as a pending generation indefinitely. Health recovery
is also capped by the shared rebuild deadline.

The wait is bounded by evidence rather than by a fixed budget. While the state
file says `building`, the client waits for that compile (backstopped by
`TEST_DAEMON_REBUILD_WAIT_MS`, also shared by generation loading and health
recovery). When it says
otherwise and the bundle is still behind, the watcher never noticed the edit —
reported after `TEST_DAEMON_WATCH_NOTICE_MS`, so a wedge surfaces in seconds
instead of minutes.

Watched directories compare by **listing**, not mtime. Creating and removing a
scratch file inside one moves its mtime while leaving the listing identical;
rspack compares contents and does not rebuild, so an mtime check would wait for
a rebuild that never comes and cry wedged on a healthy daemon. Dotfiles are
excluded from the listing so a stray `.DS_Store` cannot do the same.

**The guard only applies while a daemon is up.** The stamp is a file, so it
outlives the process — a stopped daemon plus an edited tree would otherwise read
as stale forever, and the run would exit 2 before starting the daemon that
clears it. That would brick `test-run daemon stop && test-run`, the recovery
path the error message itself recommends.

**No stamp is not "fresh".** An app whose `rspack.config.js` has no
`BuildStampPlugin` gets `freshness: "unknown"` on every machine-readable payload
and a warning on the console.

This applies to grep runs, file-targeted runs and bare full runs alike. It used
to run only for file-targeted (`-f`/path) invocations, which left the everyday
`test-run <pattern>` and `test-run -t <pattern>` forms reporting confident green
against a wedged daemon (fo-u728l). Until fo-zdpf0 it also reconstructed the
input set from a hand-written list of source roots and extensions; any drift
from rspack's real watch set gave a wrong answer in both directions — false
wedges that blocked pushes, and the silent opposite.

### Wedged-empty-bundle detection

The daemon can enter a state where a rebuild fired (so `builtAt` is fresh and the
staleness guard passes) but the bundle collapsed to **0 suites**, while
`/test/health` still reports `status: "ready"`. A bare full run against it
returns a clean-looking `{tests: 0, success: true}` — a false all-clear
indistinguishable from "everything passed".

The client (`bin/test-run`) guards this two ways:

1. **Pre-run gate** — before dispatching, it re-polls `/test/health`; a `ready`
   daemon reporting `suites: 0` (after a brief settle poll to rule out a cold
   boot still registering specs) is reported as `wedged_empty_bundle` (exit 2),
   not run.
2. **Post-run confirmation** — a `done` event with `suitesTotal: 0` is reported
   as `wedged_empty_bundle` rather than a genuine `no_tests_matched`. With
   `suitesTotal > 0`, a `testsMatched: 0` result stays a real no-match.

Older daemons that omit `suites`/`suitesTotal` never trigger either path
(missing data is never escalated to a wedge). Fix a wedge by bouncing the
daemon: `./scripts/test-run daemon stop` (auto-restarts on the next run).

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `TEST_PORT` | `9100` | Port for daemon HTTP server |
| `TEST_DAEMON` | - | Set to any value to enable daemon mode |
| `TEST_DAEMON_RELOAD_FILE` | `imports/startup/tests/server.ts` | File to touch when triggering a hot reload after Mongo timeouts |
| `TEST_DAEMON_STARTUP_TIMEOUT_MS` | `240000` | Soft per-attempt budget for `meteor test` to reach a serving `/test/health`. After this, the poller keeps waiting only if the daemon log is still being written (forward-progress signal). |
| `TEST_DAEMON_STARTUP_HARD_TIMEOUT_MS` | `600000` | Hard per-attempt ceiling — even with continuous log activity we never wait longer than this for a single attempt before retrying / failing. |
| `TEST_DAEMON_IDLE_TIMEOUT_MS` | `3600000` (1 h) | The daemon exits on its own after this long with no `/test/run` request, notifying connected clients with the `daemon-shutdown` event and SIGTERMing its whole process group (mongod, rspack watchers). File-change rebuilds do not count as activity; a run in flight keeps it alive. `0` disables. The cost of an idle exit is one cold start. |

## File Tracking

The daemon tracks which file each test suite comes from by wrapping `describe()` to capture stack traces at registration time. This enables:

- Running tests by file path
- The `/test/files` endpoint
- Better error attribution

**Supported patterns:**
- `*.app-spec.ts`
- `*.app-test.ts`
- `*.spec.ts`
- `*.test.ts`
- `*.app-spec.js`
- `*.app-test.js`
- `*.spec.js`
- `*.test.js`

## Limitations

1. **Server tests only** - The daemon runs with `TEST_CLIENT=0`. Client-side tests (those in `client/` folders) are not available via the daemon because they require a browser.

2. **Hot reload** - The daemon runs Meteor in watch mode, so code changes are picked up automatically. When you save a file, Meteor rebuilds and the daemon restarts with the new code. No manual restart needed.

3. **Shared state** - Tests share the same Meteor/MongoDB instance. Use `resetDatabase()` in `beforeEach()` to ensure isolation.

## Daemon Management

### Lock File

The daemon uses a lock file (`.meteor/local/test-daemon.lock`) to prevent multiple instances from starting simultaneously. If the lock becomes stale (>3 minutes old or owner process dead), it's automatically cleaned up.

### PID File

The daemon's process ID is stored in `.meteor/local/test-daemon.pid`. This enables:
- Clean shutdown via `daemon stop`
- Process group termination (kills child processes)

### Log File

Daemon output is written to `.meteor/local/test-daemon.log`. Check this if the daemon fails to start.

## Troubleshooting

### Daemon won't start

1. Check if something is using port 9100:
   ```bash
   lsof -i:9100
   ```

2. Check the log file:
   ```bash
   cat .meteor/local/test-daemon.log
   ```

3. Clean up stale files and restart:
   ```bash
   rm .meteor/local/test-daemon.pid .meteor/local/test-daemon.lock
   ./scripts/test-run daemon start
   ```

### Tests not found for file

1. Verify the file path is in the mapping:
   ```bash
   curl -s http://localhost:9100/test/files | jq 'keys | .[]' | grep -i yourfile
   ```

2. If missing, the file may be a client-side test (not supported) or the daemon needs restart.

### Stale test results

Restart the daemon after code changes:
```bash
./scripts/test-run daemon restart
```
