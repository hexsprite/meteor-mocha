import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../package/bin/test-run', import.meta.url));

test('a stuck reload returns stale JSON without dispatching tests', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reload-cli-'));
  let dispatched = false;
  const server = http.createServer((req, res) => {
    if (req.url !== '/test/health') dispatched = true;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'ready', running: false, suites: 373, generation: 'loaded-A', bundle: 'app-test/server' }));
  });
  try {
    const bundle = path.join(dir, '_build-daemon/app-test');
    fs.mkdirSync(bundle, { recursive: true });
    fs.writeFileSync(path.join(bundle, '.build-stamp-server.json'), JSON.stringify({ builtAt: 1, newestInputMtime: 1, inputs: [], generation: 'compiled-B' }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, '--json'], {
        cwd: dir,
        env: { ...process.env, TEST_PORT: String(port), TEST_DAEMON_RELOAD_WAIT_MS: '1000' },
        timeout: 10000,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (data) => { stdout += data; });
      child.stderr.on('data', (data) => { stderr += data; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(result.code, 2, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.success, false);
    assert.equal(payload.stale, true);
    assert.match(payload.error, /stuck reload.*1s/i);
    assert.equal(dispatched, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
