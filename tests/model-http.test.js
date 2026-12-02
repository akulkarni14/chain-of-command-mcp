import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { ChatModel } from '../src/model.js';
import { DemoModel, demoInput } from '../src/demo-model.js';
import { runTask } from '../src/engine.js';

test('full team workflow runs through the real HTTP adapter against a local fixture', async t => {
  const fixture = new DemoModel(); let calls = 0;
  const server = http.createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer fixture-key');
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.equal(body.model, 'fixture-model'); assert.ok(body.max_tokens > 0);
      const stage = /^You are the (.*?) agent/.exec(body.messages[0].content)[1];
      const response = await fixture.complete({ stage, context: JSON.parse(body.messages[1].content) });
      calls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(response.value) } }], usage: response.usage }));
    } catch (error) { res.writeHead(500); res.end('Fixture failure'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const model = new ChatModel({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'fixture-model', apiKey: 'fixture-key' });
  const result = await runTask(demoInput, model);
  assert.equal(result.status, 'completed'); assert.match(result.answer, /20 users/);
  assert.equal(result.usage.calls, calls); assert.equal(result.usage.callsWithUsage, calls);
  assert.ok(result.finalAudit.every(s => s.accepted));
});
