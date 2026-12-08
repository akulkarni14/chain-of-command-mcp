import test from 'node:test';
import assert from 'node:assert/strict';
import { runTask } from '../src/engine.js';
import { GroqModel, ModelError } from '../src/model.js';

const source = { id: 'brief', text: 'The pilot has 20 users.' };
const finding = { summary: 'Pilot size', claims: [{ id: 'size', text: source.text, evidence: [{ sourceId: 'brief', quote: source.text }], assumptions: [], dependsOn: [] }], messages: [] };
const response = value => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(value) } }] }));

test('explicit extraction completes in exactly one physical request', async () => {
  let requests = 0;
  const model = new GroqModel({ apiKey: 'fixture', backupApiKey: '', fetchImpl: async (_, options) => {
    requests++;
    const schema = JSON.parse(options.body).response_format.json_schema.schema;
    function check(node) {
      if (!node || typeof node !== 'object') return;
      if (node.properties) { assert.deepEqual(node.required, Object.keys(node.properties)); assert.equal(node.additionalProperties, false); }
      Object.values(node).forEach(value => Array.isArray(value) ? value.forEach(check) : check(value));
    }
    check(schema);
    return response(finding);
  } });
  const result = await runTask({ prompt: 'How many pilot users?', sources: [source], execution: 'extractive' }, model);
  assert.equal(result.status, 'completed');
  assert.equal(requests, 1); assert.equal(result.usage.calls, requests);
  assert.equal(result.finalAudit[0].accepted, true);
  assert.equal(result.reviews[0].method, 'exact_quote');
});

test('extractive output copies verified source text and never releases a generated paraphrase', async () => {
  const result = await runTask({ prompt: 'Pilot size?', sources: [source], execution: 'extractive' }, { complete: async () => ({ value: { ...finding, claims: [{ ...finding.claims[0], text: 'The pilot has 200 users.' }] } }) });
  assert.equal(result.status, 'completed');
  assert.match(result.answer, /20 users/); assert.doesNotMatch(result.answer, /200 users/);
  assert.equal(result.evidence[0].text, source.text);
  assert.equal(result.events.find(event => event.stage === 'extractive_quote_selected').proposedText, 'The pilot has 200 users.');
});

test('failed dependencies block all descendants without model calls', async () => {
  const ran = [];
  const result = await runTask({ prompt: 'Research report', sources: [source], execution: 'sequential', limits: { maxModelRetries: 0 } }, { complete: async req => {
    if (req.stage === 'planner') return { value: { criteria: ['Report'], tasks: [
      { id: 'three', role: 'check', instruction: 'check', dependsOn: ['two'] },
      { id: 'two', role: 'write', instruction: 'write', dependsOn: ['one'] },
      { id: 'one', role: 'research', instruction: 'research', dependsOn: [] },
    ] } };
    ran.push(req.context.task.id); throw new ModelError('Provider refused');
  } });
  assert.deepEqual(ran, ['one']);
  assert.equal(result.events.filter(e => e.stage === 'specialist_blocked').length, 2);
  assert.equal(result.taskStates.two, 'blocked');
  assert.equal(result.taskStates.one, 'failed');
});

test('backup key cannot bypass a one-call execution budget', async () => {
  let requests = 0;
  const model = new GroqModel({ apiKey: 'primary', backupApiKey: 'backup', fetchImpl: async () => { requests++; return new Response('', { status: 429 }); } });
  const result = await runTask({ prompt: 'Pilot size?', sources: [source], limits: { maxCalls: 1 } }, model);
  assert.equal(requests, 1); assert.equal(result.usage.calls, 1); assert.equal(result.status, 'limited');
});

test('hard ceiling is twelve physical requests even when a caller asks for 200', async () => {
  let requests = 0;
  const model = new GroqModel({ apiKey: 'primary', backupApiKey: '', fetchImpl: async () => { requests++; return response({ answer: 'Checked', limitations: [] }); } });
  const result = await runTask({ prompt: 'Test', mode: 'baseline', baselinePasses: 30, limits: { maxCalls: 200, maxToolCalls: 0 } }, model);
  assert.equal(requests, 12); assert.equal(result.usage.calls, 12);
});

test('429 cooldown prevents repeated requests and preserves terminal state', async () => {
  let requests = 0;
  const model = new GroqModel({ apiKey: 'primary', backupApiKey: '', fetchImpl: async () => { requests++; return new Response('', { status: 429, headers: { 'retry-after': '60' } }); } });
  const result = await runTask({ prompt: 'Test', mode: 'baseline', limits: { timeoutMs: 1000 } }, model);
  assert.equal(result.status, 'limited'); assert.equal(requests, 1);
  await assert.rejects(model.complete({ stage: 'baseline', context: {}, schema: '{}', maxOutputTokens: 100 }), e => e.code === 'HTTP_429');
  assert.equal(requests, 1);
});

test('a format retry followed by 429 retains its format context and can recover', async () => {
  let calls = 0;
  const model = { complete: async request => {
    calls++;
    if (calls === 1) throw new ModelError('Malformed output', { format: true });
    assert.ok(request.context.outputCorrection);
    if (calls === 2) throw Object.assign(new ModelError('Rate limit', { retryable: true }), { code: 'HTTP_429', retryAfterMs: 1 });
    return { value: { answer: 'Recovered', limitations: [] } };
  } };
  const result = await runTask({ prompt: 'Test', mode: 'baseline' }, model);
  assert.equal(result.status, 'completed'); assert.equal(result.usage.calls, 3);
});
