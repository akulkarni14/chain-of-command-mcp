import test from 'node:test';
import assert from 'node:assert/strict';
import { GroqModel } from '../src/model.js';

const args = { stage: 'planner', context: { prompt: 'test' }, schema: '{}', maxOutputTokens: 128 };

test('Groq model uses the official endpoint, configured model and bearer key', async () => {
  let request;
  const model = new GroqModel({ apiKey: 'fixture-secret', model: 'fixture-model', fetchImpl: async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"criteria":["answer"],"tasks":[{"id":"a","role":"researcher","instruction":"answer","dependsOn":[]}]}' } }], usage: { total_tokens: 12 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  } });
  const result = await model.complete(args);
  assert.equal(request.url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(request.options.headers.Authorization, 'Bearer fixture-secret');
  const body = JSON.parse(request.options.body);
  assert.equal(body.model, 'fixture-model');
  assert.equal(body.response_format.type, 'json_schema');
  assert.equal(body.response_format.json_schema.strict, false);
  assert.deepEqual(body.response_format.json_schema.schema, {});
  assert.equal(body.reasoning_effort, 'low');
  assert.equal(body.include_reasoning, false);
  assert.equal(result.usage.total_tokens, 12);
});

test('Groq model accepts the legacy lowercase local environment name', () => {
  const previous = process.env.groq_api_key;
  process.env.groq_api_key = 'legacy-fixture';
  try { assert.equal(new GroqModel().apiKey, 'legacy-fixture'); }
  finally { if (previous === undefined) delete process.env.groq_api_key; else process.env.groq_api_key = previous; }
});

test('Groq rate limits are retryable and response bodies are not exposed', async () => {
  const model = new GroqModel({ apiKey: 'fixture-secret', fetchImpl: async () => new Response('PRIVATE provider detail', { status: 429 }) });
  await assert.rejects(model.complete(args), error => error.retryable === true && error.code === 'HTTP_429' && !error.message.includes('PRIVATE'));
});

test('Groq uses a backup key only after the primary key is rate limited', async () => {
  const credentials = [];
  const model = new GroqModel({ apiKey: 'primary-secret', backupApiKey: 'backup-secret', fetchImpl: async (_, options) => {
    credentials.push(options.headers.Authorization);
    if (credentials.length === 1) return new Response('rate limited', { status: 429 });
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"criteria":["answer"],"tasks":[{"id":"a","role":"researcher","instruction":"answer","dependsOn":[]}]}' } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  } });
  await model.complete(args);
  assert.deepEqual(credentials, ['Bearer primary-secret', 'Bearer backup-secret']);
});

test('Groq never uses a backup key for authentication failures', async () => {
  let requests = 0;
  const model = new GroqModel({ apiKey: 'primary-secret', backupApiKey: 'backup-secret', fetchImpl: async () => { requests++; return new Response('denied', { status: 401 }); } });
  await assert.rejects(model.complete(args), /HTTP 401/);
  assert.equal(requests, 1);
});

test('Groq authentication failures are not retryable', async () => {
  const model = new GroqModel({ apiKey: 'fixture-secret', fetchImpl: async () => new Response('PRIVATE provider detail', { status: 401 }) });
  await assert.rejects(model.complete(args), error => error.retryable === false && error.code === 'HTTP_401');
});

test('Groq requests have a bounded timeout', async () => {
  const model = new GroqModel({ apiKey: 'fixture-secret', timeoutMs: 20, fetchImpl: async (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) });
  await assert.rejects(model.complete(args), error => error.retryable === true && error.code === 'MODEL_TIMEOUT');
});
