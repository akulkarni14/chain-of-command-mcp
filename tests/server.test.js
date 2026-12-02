import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';
import { DemoModel, demoInput } from '../src/demo-model.js';

async function connect(model) {
  const server = createServer(model);
  const client = new Client({ name: 'integration-test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await client.connect(a);
  return { server, client, call: async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  } };
}

test('MCP client can discover tools, submit a task, poll progress and retrieve evidence', async () => {
  const { client, server, call } = await connect(new DemoModel());
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), ['cancel_task', 'get_task_progress', 'get_task_result', 'get_task_trace', 'list_tasks', 'submit_task']);
    const { taskId } = await call('submit_task', demoInput);
    let progress;
    for (let i = 0; i < 100; i++) {
      progress = await call('get_task_progress', { taskId });
      if (progress.status !== 'running') break;
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(progress.status, 'completed');
    const result = await call('get_task_result', { taskId });
    assert.match(result.answer, /20 users/); assert.equal(result.evidence.length, 2);
    const trace = [];
    let offset = 0, page;
    do {
      page = await call('get_task_trace', { taskId, offset, limit: 3 });
      trace.push(...page.events); offset = page.nextOffset;
    } while (page.hasMore);
    assert.deepEqual(trace, result.events);
    assert.ok(trace.some(e => e.stage === 'model_completed' && e.taskId === 'size'));
    const unknown = await client.callTool({ name: 'get_task_result', arguments: { taskId: 'missing' } });
    assert.equal(unknown.isError, true);
  } finally { await client.close(); await server.close(); }
});

test('MCP cancellation interrupts provider work', async () => {
  const { client, server, call } = await connect({ complete: () => new Promise(() => {}) });
  try {
    const { taskId } = await call('submit_task', demoInput);
    await call('cancel_task', { taskId });
    let result;
    for (let i = 0; i < 100; i++) {
      result = await call('get_task_result', { taskId });
      if (result.status !== 'running') break;
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(result.status, 'limited'); assert.match(result.limitations.join(' '), /cancelled/);
  } finally { await client.close(); await server.close(); }
});
