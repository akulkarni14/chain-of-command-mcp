import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';
import { JobStore } from '../src/store.js';
import { DemoModel, demoInput } from '../src/demo-model.js';

test('MCP exposes persisted results and task IDs after a server restart', async t => {
  const root = resolve(tmpdir()), directory = mkdtempSync(join(root, 'coc-mcp-'));
  t.after(() => {
    assert.equal(dirname(resolve(directory)), root); assert.ok(basename(directory).startsWith('coc-mcp-'));
    rmSync(directory, { recursive: true, force: true });
  });
  async function connect() {
    const server = createServer(new DemoModel(), { store: new JobStore(directory) });
    const client = new Client({ name: 'restart-test', version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b); await client.connect(a);
    const call = async (name, args = {}) => {
      const response = await client.callTool({ name, arguments: args });
      assert.ok(!response.isError, JSON.stringify(response));
      return JSON.parse(response.content[0].text);
    };
    return { call, close: async () => { await client.close(); await server.close(); } };
  }
  const first = await connect(); let taskId;
  try {
    ({ taskId } = await first.call('submit_task', demoInput));
    let result;
    for (let i = 0; i < 100; i++) {
      result = await first.call('get_task_result', { taskId });
      if (result.status !== 'running') break;
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(result.status, 'completed');
  } finally { await first.close(); }
  const second = await connect();
  try {
    const { tasks } = await second.call('list_tasks'); assert.equal(tasks[0].taskId, taskId);
    const result = await second.call('get_task_result', { taskId });
    assert.match(result.answer, /20 users/); assert.equal(result.reviews.length, 2);
    assert.ok(result.finalAudit.every(s => s.accepted));
    const cancel = await second.call('cancel_task', { taskId }); assert.equal(cancel.cancellationRequested, false);
  } finally { await second.close(); }
});
