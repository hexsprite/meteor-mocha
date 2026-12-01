import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { hasMongoTimeoutEvidence, isMongoTimeoutMessage } = require('../../package/bin/test-run');
const socketTimeout = 'Socket connect timed out after 80853ms (connectTimeoutMS: 30000)';
const logTail = Array(15).fill('    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)');

test('recognizes the Mongo driver socket connect timeout message', () => {
  assert.equal(isMongoTimeoutMessage(socketTimeout), true);
});

test('finds the socket timeout in crash diagnostics after the outer error scrolls out', () => {
  assert.equal(hasMongoTimeoutEvidence({ error: socketTimeout }, logTail), true);
});

test('finds the nested driver error in the last 15 lines without a diagnostic message', () => {
  const nestedTail = ['[cause]: MongoNetworkTimeoutError', ...logTail.slice(1)];
  assert.equal(hasMongoTimeoutEvidence({}, nestedTail), true);
});

test('leaves unrelated startup crashes and ordinary socket timeouts alone', () => {
  assert.equal(hasMongoTimeoutEvidence({ error: 'TypeError: invalid configuration' }, logTail), false);
  assert.equal(isMongoTimeoutMessage('Socket connect timed out after 200ms'), false);
});
