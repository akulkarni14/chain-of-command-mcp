import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CreateMessageRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createHttpServer } from '../src/http-server.js';
import { DemoModel } from '../src/demo-model.js';
import { SamplingModel } from '../src/model.js';

function memoryStore() {
  const records = new Map();
  return { load: () => [], save: job => records.set(job.id, { status: job.status }), remove: id => records.delete(id), records };
}

async function samplingClient(app, handler, capabilities = { sampling: {} }) {
  const client = new Client({ name: 'regression', version: '1' }, { capabilities });
  if (handler) client.setRequestHandler(CreateMessageRequestSchema, handler);
  const transport = new StreamableHTTPClientTransport(new URL(`${app.origin}/mcp`), {
    fetch: (url, options) => options?.method === 'GET' ? Promise.resolve(new Response(null, { status: 405 })) : fetch(url, options),
  });
  await client.connect(transport);
  return { client, transport, call: async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text) };
}

const createSamplingHttpServer = options => createHttpServer({ ...options, model: new SamplingModel(undefined, { requestBound: true }) });

test('reproduces SDK timeout when sampling has no related request and no GET stream', async t => {
  const app = await createSamplingHttpServer({ store: memoryStore(), port: 0, host: '127.0.0.1' });
  t.after(() => app.close());
  let received = false;
  const { client } = await samplingClient(app, async () => { received = true; throw new Error('unexpected'); });
  t.after(() => client.close());
  const session = [...app.sessions.values()][0];
  await assert.rejects(session.mcp.server.createMessage({ messages: [{ role: 'user', content: { type: 'text', text: 'test' } }], maxTokens: 10 }, { timeout: 25 }), error => error.code === -32001);
  assert.equal(received, false);
});

test('unsupported HTTP clients fail promptly and polling exposes the cause', async t => {
  const app = await createSamplingHttpServer({ store: memoryStore(), port: 0, host: '127.0.0.1' });
  t.after(() => app.close());
  const { client, call } = await samplingClient(app, undefined, {});
  t.after(() => client.close());
  const { taskId } = await call('submit_task', { prompt: 'test' });
  await new Promise(resolve => setImmediate(resolve));
  const result = await call('get_task_result', { taskId });
  assert.equal(result.status, 'failed');
  assert.match(result.limitations.join(' '), /did not advertise/);
});

for (const action of ['reject', 'cancel', 'disconnect', 'stream_disconnect', 'timeout']) {
  test(`HTTP sampling ${action} settles task and clears pending requests`, async t => {
    const store = memoryStore();
    const app = await createSamplingHttpServer({ store, port: 0, host: '127.0.0.1' });
    t.after(() => app.close());
    let started;
    const received = new Promise(resolve => { started = resolve; });
    const { client, transport, call } = await samplingClient(app, async (_, extra) => {
      started();
      if (action === 'reject') throw new Error('Rejected PRIVATE_PAYLOAD');
      return new Promise((_, reject) => extra.signal.addEventListener('abort', () => reject(extra.signal.reason), { once: true }));
    });
    t.after(() => client.close());
    const session = [...app.sessions.values()][0];
    if (action === 'timeout') session.model.timeoutMs = 100;
    const { taskId } = await call('submit_task', { prompt: 'private prompt' });
    const polling = call('get_task_result', { taskId }).catch(error => error);
    await received;
    if (action === 'cancel') await call('cancel_task', { taskId });
    if (action === 'disconnect') { await transport.terminateSession(); await client.close(); }
    if (action === 'stream_disconnect') await client.close();
    await polling;
    await session.mcp.drain();
    assert.notEqual(store.records.get(taskId).status, 'running');
    assert.equal(session.model.pending.size, 0);
    assert.equal(session.model.active.size, 0);
    if (!action.includes('disconnect')) {
      const result = await call('get_task_result', { taskId });
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PAYLOAD/);
    }
  });
}

test('opening another session does not reload or interrupt running jobs', async t => {
  const store = memoryStore(); let loads = 0;
  store.load = () => { loads++; return []; };
  const app = await createSamplingHttpServer({ store, port: 0, host: '127.0.0.1' });
  t.after(() => app.close());
  const first = await samplingClient(app, async () => { throw new Error('unused'); });
  const { taskId } = await first.call('submit_task', { prompt: 'test' });
  const second = await samplingClient(app, undefined, {});
  t.after(() => first.client.close()); t.after(() => second.client.close());
  assert.equal(loads, 1);
  assert.equal(store.records.get(taskId).status, 'running');
  await first.call('cancel_task', { taskId });
});

test('Streamable HTTP MCP endpoint supports initialize, discovery and task execution', async t => {
  const app = await createHttpServer({ model: new DemoModel(), store: memoryStore(), port: 0, host: '127.0.0.1' });
  t.after(() => app.close());
  const health = await fetch(`${app.origin}/health?check=1`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok', transport: 'streamable-http', endpoint: '/mcp', authentication: 'none', modelMode: 'server-provider' });
  const client = new Client({ name: 'streamable-http-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${app.origin}/mcp`));
  await client.connect(transport); t.after(() => client.close());
  const { tools } = await client.listTools(); assert.ok(tools.some(tool => tool.name === 'submit_task'));
  const response = await client.callTool({ name: 'submit_task', arguments: { prompt: 'How many users are in the pilot, and how long does it last?', sources: [{ id: 'brief', text: 'The pilot has 20 users. The pilot lasts 4 weeks.' }] } });
  const submitted = JSON.parse(response.content[0].text); assert.ok(submitted.taskId);
  let result;
  for (let i = 0; i < 100; i++) {
    const current = await client.callTool({ name: 'get_task_result', arguments: { taskId: submitted.taskId } });
    result = JSON.parse(current.content[0].text); if (result.status !== 'running') break;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(result.status, 'completed'); assert.match(result.answer, /20 users/);
});

test('public endpoint completes sampling over polling POST streams without a standalone GET stream', async t => {
  const app = await createSamplingHttpServer({ store: memoryStore(), port: 0, host: '127.0.0.1' });
  t.after(() => app.close());
  const fixture = new DemoModel();
  const client = new Client({ name: 'sampling-client', version: '1.0.0' }, { capabilities: { sampling: {} } });
  client.setRequestHandler(CreateMessageRequestSchema, async request => {
    const stage = /^You are the (.*?) agent/.exec(request.params.systemPrompt)?.[1];
    const context = JSON.parse(request.params.messages[0].content.text);
    const response = await fixture.complete({ stage, context });
    return { model: 'client-provided-fixture', stopReason: 'endTurn', role: 'assistant', content: { type: 'text', text: JSON.stringify(response.value) } };
  });
  const transport = new StreamableHTTPClientTransport(new URL(`${app.origin}/mcp`), {
    fetch: (url, options) => options?.method === 'GET' ? Promise.resolve(new Response(null, { status: 405 })) : fetch(url, options),
  });
  await client.connect(transport);
  t.after(() => client.close());
  const submittedResponse = await client.callTool({ name: 'submit_task', arguments: { prompt: 'How many users are in the pilot, and how long does it last?', sources: [{ id: 'brief', text: 'The pilot has 20 users. The pilot lasts 4 weeks.' }] } });
  const { taskId } = JSON.parse(submittedResponse.content[0].text);
  let result;
  for (let i = 0; i < 100; i++) {
    result = JSON.parse((await client.callTool({ name: 'get_task_result', arguments: { taskId } })).content[0].text);
    if (result.status !== 'running') break;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(result.status, 'completed'); assert.match(result.answer, /20 users/);
});
