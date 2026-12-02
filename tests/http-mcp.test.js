import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CreateMessageRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createHttpServer } from '../src/http-server.js';
import { DemoModel } from '../src/demo-model.js';

test('Streamable HTTP MCP endpoint supports initialize, discovery and task execution', async t => {
  const app = await createHttpServer({ model: new DemoModel(), port: 0, host: '127.0.0.1' });
  t.after(() => app.close());
  const health = await fetch(`${app.origin}/health`);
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

test('public endpoint can use client sampling without a server model API key', async t => {
  const app = await createHttpServer({ port: 0, host: '127.0.0.1' });
  t.after(() => app.close());
  const fixture = new DemoModel();
  const client = new Client({ name: 'sampling-client', version: '1.0.0' }, { capabilities: { sampling: {} } });
  client.setRequestHandler(CreateMessageRequestSchema, async request => {
    const stage = /^You are the (.*?) agent/.exec(request.params.systemPrompt)?.[1];
    const context = JSON.parse(request.params.messages[0].content.text);
    const response = await fixture.complete({ stage, context });
    return { model: 'client-provided-fixture', stopReason: 'endTurn', role: 'assistant', content: { type: 'text', text: JSON.stringify(response.value) } };
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${app.origin}/mcp`)));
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
