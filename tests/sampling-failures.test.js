import test from 'node:test';
import assert from 'node:assert/strict';
import { SamplingModel } from '../src/model.js';
import { executionContext } from '../src/logging.js';
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from '@modelcontextprotocol/sdk/shared/protocol.js';

const args = { stage: 'planner', context: { prompt: 'PRIVATE_PROMPT' }, schema: '{}', maxOutputTokens: 128 };
const server = createMessage => ({ getClientCapabilities: () => ({ sampling: {} }), createMessage });

test('installed SDK default is 60 seconds', () => assert.equal(DEFAULT_REQUEST_TIMEOUT_MSEC, 60000));

test('client rejection retains original exception and emits safe structured diagnostics', async t => {
  const lines = [];
  t.mock.method(process.stderr, 'write', line => { lines.push(line); return true; });
  const original = Object.assign(new Error('Denied PRIVATE_PROMPT Bearer TOPSECRET'), { name: 'McpError', code: -32603, data: { secret: 'TOPSECRET' } });
  const model = new SamplingModel(server(async () => { throw original; }));
  await executionContext.run({ taskId: 'job-test' }, async () => {
    await assert.rejects(model.complete(args), error => error.cause === original && error.code === -32603);
  });
  const failure = lines.map(line => JSON.parse(line)).find(record => record.event === 'sampling_failed');
  assert.equal(failure.taskId, 'job-test'); assert.equal(failure.stage, 'planner');
  assert.equal(failure.errorName, 'McpError'); assert.equal(failure.errorCode, -32603);
  assert.ok(failure.timestamp); assert.equal(typeof failure.durationMs, 'number');
  assert.doesNotMatch(lines.join(''), /PRIVATE_PROMPT|TOPSECRET/);
});

test('sampling has a bounded timeout even when client never responds', async () => {
  const model = new SamplingModel(server(() => new Promise(() => {})), { timeoutMs: 20 });
  await assert.rejects(model.complete(args), /sampling timeout/);
  assert.equal(model.pending.size, 0);
});

test('disconnection terminates pending sampling', async () => {
  const model = new SamplingModel(server(() => new Promise(() => {})));
  const call = model.complete(args);
  model.disconnect();
  await assert.rejects(call, /sampling disconnected/);
});

test('cancellation removes queued requests before any model work', async () => {
  const model = new SamplingModel(server(() => assert.fail('must not send')), { requestBound: true });
  const controller = new AbortController();
  const call = model.complete({ ...args, signal: controller.signal });
  controller.abort();
  await assert.rejects(call, /sampling cancelled/);
  assert.equal(model.pending.size, 0);
});

test('queued requests expire without polling and do not remain stuck', async () => {
  const model = new SamplingModel(server(() => assert.fail('must not send')), { requestBound: true, timeoutMs: 20 });
  await assert.rejects(model.complete(args), /sampling timeout/);
  assert.equal(model.pending.size, 0);
});

test('sampling uses the originating poll request id and preserves task correlation', async () => {
  const model = new SamplingModel(server(async (params, options) => {
    assert.equal(options.relatedRequestId, 42);
    assert.equal(options.timeout, 45000);
    return { content: { type: 'text', text: '{}' } };
  }), { requestBound: true });
  const call = executionContext.run({ taskId: 'job-42' }, () => model.complete(args));
  await model.pump('other-job', { requestId: 43 });
  assert.equal(model.pending.size, 1);
  await model.pump('job-42', { requestId: 42 });
  await call;
});
