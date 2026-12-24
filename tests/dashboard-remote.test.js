import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createDashboard } from '../src/dashboard.js';
import { createHttpServer } from '../src/http-server.js';
import { DemoModel, demoInput } from '../src/demo-model.js';

function memoryStore() {
  const records = new Map();
  return { load: () => [], save: job => records.set(job.id, job), remove: id => records.delete(id), records };
}

async function waitForResult(origin, taskId) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await fetch(`${origin}/api/tasks/${taskId}`);
    assert.equal(response.status, 200);
    const result = await response.json();
    if (result.status !== 'running') return result;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('Remote task did not finish');
}

test('dashboard executes and inspects tasks through a remote Streamable HTTP MCP server', async t => {
  const mcp = await createHttpServer({ model: new DemoModel(), store: memoryStore(), port: 0, host: '127.0.0.1' });
  const dashboard = await createDashboard({ mcpUrl: `${mcp.origin}/mcp`, port: 0, host: '127.0.0.1' });
  t.after(async () => { await dashboard.close(); await mcp.close(); });

  const config = await (await fetch(`${dashboard.origin}/api/config`)).json();
  assert.equal(config.configured, true);
  assert.equal(config.modelName, 'Remote MCP server');
  assert.equal(Object.hasOwn(config, 'mcpUrl'), false);

  const submit = await fetch(`${dashboard.origin}/api/tasks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Session-Token': config.token },
    body: JSON.stringify(demoInput),
  });
  assert.equal(submit.status, 202);
  const { taskId } = await submit.json();
  assert.match(taskId, /^[a-f0-9-]{36}$/);

  const result = await waitForResult(dashboard.origin, taskId);
  assert.equal(result.status, 'completed');
  assert.match(result.answer, /20 users/);
  assert.equal(result.execution.remote, true);

  const progress = await (await fetch(`${dashboard.origin}/api/tasks/${taskId}/progress`)).json();
  assert.equal(progress.status, 'completed');
  const trace = await (await fetch(`${dashboard.origin}/api/tasks/${taskId}/trace?offset=0&limit=100`)).json();
  assert.equal(trace.taskId, taskId);
  assert.ok(Array.isArray(trace.events));
  assert.equal((await (await fetch(`${dashboard.origin}/api/tasks`)).json()).tasks.some(task => task.taskId === taskId), true);

  const cancel = await fetch(`${dashboard.origin}/api/tasks/${taskId}/cancel`, {
    method: 'POST',
    headers: { 'X-Session-Token': config.token },
  });
  assert.equal(cancel.status, 200);
  assert.equal((await cancel.json()).cancellationRequested, false);
});

test('dashboard bounds remote MCP connection timeouts and redacts upstream details', async t => {
  const upstream = http.createServer(() => {});
  await new Promise((resolve, reject) => { upstream.once('error', reject); upstream.listen(0, '127.0.0.1', resolve); });
  t.after(() => upstream.close());
  const endpoint = `http://127.0.0.1:${upstream.address().port}/mcp`;
  await assert.rejects(createDashboard({ mcpUrl: endpoint, mcpTimeoutMs: 25, port: 0, host: '127.0.0.1' }), error => {
    assert.equal(error.status, 502);
    assert.equal(error.message, 'Remote MCP server request failed');
    return true;
  });
});
