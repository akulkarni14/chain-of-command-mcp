import test from 'node:test';
import assert from 'node:assert/strict';
import { SamplingModel } from '../src/model.js';

test('sampling model sends role prompt and parses client JSON', async () => {
  let request;
  const model = new SamplingModel({ getClientCapabilities: () => ({ sampling: {} }), createMessage: async value => {
    request = value;
    return { stopReason: 'endTurn', content: { type: 'text', text: '{"answer":"From client"}' } };
  } });
  const response = await model.complete({ stage: 'baseline', context: { prompt: 'Question' }, schema: '{}', maxOutputTokens: 100 });
  assert.deepEqual(response.value, { answer: 'From client' });
  assert.equal(request.maxTokens, 100); assert.match(request.systemPrompt, /baseline agent/);
});

test('sampling model reports unsupported clients without sending requests', async () => {
  const model = new SamplingModel({ getClientCapabilities: () => ({}), createMessage: async () => { assert.fail('must not send'); } });
  await assert.rejects(() => model.complete({ stage: 'planner', context: {}, schema: '{}', maxOutputTokens: 100 }), /did not advertise/);
});
