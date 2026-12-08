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
  assert.equal(body.response_format.json_schema.strict, true);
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

test('Groq rotates through a third key when both earlier keys are rate limited', async () => {
  const credentials = [];
  const model = new GroqModel({ apiKey: 'primary-secret', backupApiKey: 'backup-secret', backupApiKey2: 'third-secret', fetchImpl: async (_, options) => {
    credentials.push(options.headers.Authorization);
    if (credentials.length < 3) return new Response('rate limited', { status: 429 });
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"criteria":["answer"],"tasks":[{"id":"a","role":"researcher","instruction":"answer","dependsOn":[]}]}' } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  } });
  await model.complete(args);
  assert.deepEqual(credentials, ['Bearer primary-secret', 'Bearer backup-secret', 'Bearer third-secret']);
});

test('Groq ignores a third key when it duplicates an earlier credential', () => {
  const model = new GroqModel({ apiKey: 'primary-secret', backupApiKey: 'backup-secret', backupApiKey2: 'backup-secret' });
  assert.equal(model.backupApiKey2, undefined);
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

// Exercise actual tool-capable Zod schemas, not placeholder schemas.
test('strict Groq tool unions use an object root and retain server URL validation', async () => {
  const { z } = await import('zod');
  const { findingSchema, toolRequestSchema } = await import('../src/schemas.js');
  const schema = JSON.stringify(z.toJSONSchema(z.union([findingSchema, toolRequestSchema])));
  for (const value of [{ summary: 'done', claims: [], messages: [] }, { toolRequests: [{ name: 'calculate', expression: '2+2' }] }]) {
    const model = new GroqModel({ apiKey: 'fixture', fetchImpl: async (_, options) => {
      const body = JSON.parse(options.body);
      const wire = body.response_format.json_schema;
      assert.equal(wire.strict, true);
      assert.equal(wire.schema.type, 'object');
      assert.equal(wire.schema.anyOf, undefined);
      assert.deepEqual(wire.schema.required, ['result']);
      assert.equal(wire.schema.additionalProperties, false);
      assert.ok(wire.schema.properties.result.anyOf);
      assert.ok(!JSON.stringify(wire.schema).includes('"format":"uri"'));
      assert.match(body.messages[0].content, /wrap the chosen response/);
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ result: value }) } }] }));
    } });
    const result = await model.complete({ ...args, stage: 'specialist', schema });
    assert.deepEqual(result.value, value);
  }
  assert.ok(schema.includes('"format":"uri"'));
  assert.equal(toolRequestSchema.safeParse({ toolRequests: [{ name: 'fetch_url', url: 'invalid' }] }).success, false);
});

test('full orchestration passes through strict Groq wire envelopes', async () => {
  const { runTask } = await import('../src/engine.js');
  const { DemoModel, demoInput } = await import('../src/demo-model.js');
  const fixture = new DemoModel(); const stages = new Set();
  const model = new GroqModel({ apiKey: 'fixture', fetchImpl: async (_, options) => {
    const body = JSON.parse(options.body);
    const stage = body.messages[0].content.match(/^You are the (\w+) agent/)[1];
    stages.add(stage);
    const schema = body.response_format.json_schema.schema;
    assert.equal(schema.type, 'object');
    assert.ok(!JSON.stringify(schema).includes('"format":"uri"'));
    const response = await fixture.complete({ stage, context: JSON.parse(body.messages[1].content) });
    const value = schema.properties?.result ? { result: response.value } : response.value;
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(value) } }] }));
  } });
  const result = await runTask({ ...demoInput, execution: 'sequential' }, model);
  assert.equal(result.status, 'completed');
  assert.ok(result.answer);
  for (const stage of ['planner', 'specialist', 'independent_reviewer', 'reviewer', 'synthesizer', 'final_auditor']) assert.ok(stages.has(stage), stage);
});

test('rate limits expose Retry-After without leaking response bodies', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1700000000000 });
  const model = new GroqModel({ apiKey: 'fixture', backupApiKey: '', fetchImpl: async () => new Response('private', {status:429,headers:{'Retry-After':'2'}}) });
  await assert.rejects(model.complete(args), e => e.code === 'HTTP_429' && e.retryAfterMs === 2000 && !e.message.includes('private'));
});
test('same backup credential is not retried as a separate quota', async () => {
  let calls=0;
  const model = new GroqModel({ apiKey:'same',backupApiKey:'same',fetchImpl:async()=>{calls++;return new Response('',{status:429});} });
  await assert.rejects(model.complete(args)); assert.equal(calls,1);
});

test('provider JSON generation rejection uses existing format retry handling', async () => {
 const model=new GroqModel({apiKey:'fixture',fetchImpl:async()=>new Response(JSON.stringify({error:{code:'json_validate_failed',message:'private',failed_generation:'private'}}),{status:400})});
 await assert.rejects(model.complete(args), e=>e.format===true && e.code==='MODEL_INVALID_JSON' && !e.message.includes('private'));
});

test('generic HTTP 400 is not mislabeled as invalid JSON', async () => {
  const model = new GroqModel({ apiKey: 'fixture', fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'invalid_request_error', message: 'private detail' } }), { status: 400 }) });
  await assert.rejects(model.complete(args), error => error.format === false && error.code === 'HTTP_400' && !error.message.includes('private'));
});

test('format correction falls back to JSON object mode while engine validation remains active', async () => {
  let body;
  const model = new GroqModel({ apiKey: 'fixture', fetchImpl: async (_, options) => {
    body = JSON.parse(options.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"criteria":["answer"],"tasks":[{"id":"a","role":"researcher","instruction":"answer","dependsOn":[]}]}' } }] }));
  } });
  await model.complete({ ...args, context: { ...args.context, outputCorrection: { instruction: 'Correct JSON' } } });
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.match(body.messages[0].content, /matching this schema/);
});
