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
  await assert.rejects(createDashboard({ mcpUrl: endpoint, mcpTimeoutMs: 25, mcpConnectRetries: 0, port: 0, host: '127.0.0.1' }), error => {
    assert.equal(error.status, 502);
    assert.equal(error.mcpDiagnostics.phase, 'initialize');
    assert.equal(error.mcpDiagnostics.attempt, 1);
    assert.equal(error.message, 'Remote MCP server request failed');
    return true;
  });
});

test('dashboard retries a transient MCP initialization response and preserves the session', async t => {
  const mcp = await createHttpServer({ model: new DemoModel(), store: memoryStore(), port: 0, host: '127.0.0.1' });
  let requests = 0;
  const proxy = http.createServer(async (request, response) => {
    requests++;
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (requests === 1) { response.writeHead(503); return response.end('temporary upstream failure'); }
    const upstream = await fetch(`${mcp.origin}/mcp`, { method: request.method, headers: request.headers, body: chunks.length ? Buffer.concat(chunks) : undefined });
    response.writeHead(upstream.status, Object.fromEntries(upstream.headers));
    response.end(Buffer.from(await upstream.arrayBuffer()));
  });
  await new Promise((resolve, reject) => { proxy.once('error', reject); proxy.listen(0, '127.0.0.1', resolve); });
  const dashboard = await createDashboard({ mcpUrl: `http://127.0.0.1:${proxy.address().port}/mcp`, mcpConnectRetries: 1, mcpConnectRetryDelayMs: 1, port: 0, host: '127.0.0.1' });
  t.after(async () => { await dashboard.close(); await proxy.close(); await mcp.close(); });
  assert.ok(requests >= 2);
  const config = await (await fetch(`${dashboard.origin}/api/config`)).json();
  assert.equal(config.configured, true);
});

test('dashboard does not retry a non-transient MCP initialization response', async t => {
  let requests = 0;
  const upstream = http.createServer((request, response) => { requests++; response.writeHead(404, { 'Content-Type': 'text/plain' }); response.end('not an MCP endpoint'); });
  await new Promise((resolve, reject) => { upstream.once('error', reject); upstream.listen(0, '127.0.0.1', resolve); });
  t.after(() => upstream.close());
  await assert.rejects(createDashboard({ mcpUrl: `http://127.0.0.1:${upstream.address().port}/wrong`, mcpConnectRetries: 3, mcpConnectRetryDelayMs: 1, port: 0, host: '127.0.0.1' }), error => {
    assert.equal(error.mcpDiagnostics.httpStatus, 404);
    assert.equal(error.mcpDiagnostics.retryable, false);
    assert.equal(error.mcpDiagnostics.attempt, 1);
    return true;
  });
  assert.equal(requests, 1);
});
