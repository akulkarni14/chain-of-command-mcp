import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { ChatModel } from '../src/model.js';
import { findingSchema, reviewSchema, synthesisSchema } from '../src/schemas.js';
import { runTask } from '../src/engine.js';
import { DemoModel, demoInput } from '../src/demo-model.js';

test('indexed Ollama review preserves negative judgments and requires every slot', async () => {
  let omit = false;
  const model = new ChatModel({ baseUrl: 'http://localhost:11434/v1', model: 'fixture', provider: 'ollama', structuredOutput: true, strictStructuredOutput: true,
    fetchImpl: async (_, options) => {
      const body = JSON.parse(options.body);
      assert.deepEqual(body.format.properties.verdicts.required, ['t:c1']);
      assert.deepEqual(body.format.properties.criterionChecks.required, ['0']);
      assert.equal(body.format.properties.criterionChecks.properties['0'].description, 'Acceptance criterion 0: Answer');
      return Response.json({ message: { content: JSON.stringify({ verdicts: omit ? {} : { 't:c1': { supported: false, reason: 'Unsupported' } }, criterionChecks: { '0': { addressed: false, claimIds: [], taskIds: ['t'], reason: 'Missing support' } }, issues: [], targetedIssues: [] }) } });
    },
  });
  const request = { stage: 'reviewer', context: { claims: [{ id: 't:c1' }], criteria: ['Answer'] }, schema: JSON.stringify(z.toJSONSchema(reviewSchema)), maxOutputTokens: 1000 };
  const result = await model.complete(request);
  assert.deepEqual(result.value.verdicts, [{ supported: false, reason: 'Unsupported', claimId: 't:c1' }]);
  assert.equal(result.value.criterionChecks[0].index, 0);
  assert.equal(reviewSchema.safeParse(result.value).success, true);
  omit = true;
  await assert.rejects(model.complete(request), error => error.format === true);
});

test('criterion synthesis preserves reviewed citations and permits abstention', async () => {
  let abstain = false;
  const model = new ChatModel({ baseUrl: 'http://localhost:11434/v1', model: 'fixture', provider: 'ollama', structuredOutput: true,
    fetchImpl: async (_, options) => {
      const body = JSON.parse(options.body);
      assert.deepEqual(body.format.properties.statements.required, ['1']);
      assert.match(body.format.properties.statements.properties['1'].description, /research:c1, analysis:c2/);
      return Response.json({ message: { content: JSON.stringify({ statements: { '1': abstain ? null : { text: 'A proposed judgment still requiring final audit.' } }, limitations: [] }) } });
    },
  });
  const request = { stage: 'synthesizer', context: {
    coverage: [{ index: 1, criterion: 'Decide', status: 'covered', claimIds: ['research:c1', 'analysis:c2'] }],
    claims: [{ id: 'research:c1', status: 'supported' }, { id: 'analysis:c2', status: 'supported' }],
  }, schema: JSON.stringify(z.toJSONSchema(synthesisSchema)), maxOutputTokens: 1000 };
  const { value } = await model.complete(request);
  assert.deepEqual(value.statements, [{ text: 'A proposed judgment still requiring final audit.', claimIds: ['research:c1', 'analysis:c2'] }]);
  assert.ok(synthesisSchema.safeParse(value).success);
  abstain = true;
  assert.deepEqual((await model.complete(request)).value.statements, []);
  request.context.claims[0].status = 'unresolved';
  await assert.rejects(model.complete(request), /unsupported reference/);
});

test('extractive repair corrects a quotation mismatch without accepting unsupported prose', async () => {
  let attempts = 0;
  const result = await runTask({ prompt: 'Duration?', execution: 'extractive', sources: [{ id: 'brief', text: 'The trial lasts 6 days.' }] }, { complete: async request => {
    attempts++;
    if (attempts > 1) assert.ok(request.context.priorFinding);
    const text = attempts === 1 ? 'The trial lasts for 6 days.' : 'The trial lasts 6 days.';
    return { value: { summary: 'Duration', claims: [{ id: 'duration', text, evidence: [{ sourceId: 'brief', quote: text }], assumptions: [], dependsOn: [] }], messages: [] } };
  } });
  assert.equal(attempts, 2);
  assert.equal(result.status, 'completed');
  assert.equal(result.answer, 'The trial lasts 6 days. [facts:duration]');
});

test('incorrect final audit indices receive correction without bypassing audit', async () => {
  const fixture = new DemoModel(); let attempts = 0;
  const result = await runTask({ ...demoInput, limits: { ...demoInput.limits, maxMessageRounds: 0 } }, { complete: async request => {
    if (request.stage === 'final_auditor' && ++attempts === 1)
      return { value: { verdicts: [{ index: 999, supported: true, reason: 'Invalid index' }] } };
    if (request.stage === 'final_auditor') assert.ok(request.context.outputCorrection);
    return fixture.complete(request);
  } });
  assert.equal(attempts, 2);
  assert.equal(result.status, 'completed');
  assert.match(result.answer, /20 users/);
});

test('invalid planner dependencies receive bounded correction before execution', async () => {
  const fixture = new DemoModel();
  let attempts = 0;
  const result = await runTask(demoInput, { complete: async request => {
    if (request.stage === 'planner' && ++attempts === 1)
      return { value: { criteria: ['Answer'], tasks: [{ id: 'a', role: 'Research', instruction: 'Answer', dependsOn: ['a'] }] } };
    if (request.stage === 'planner') assert.ok(request.context.outputCorrection);
    return fixture.complete(request);
  } });
  assert.equal(attempts, 2);
  assert.equal(result.status, 'completed');
  assert.match(result.answer, /20 users/);
});

test('duplicate specialist IDs receive correction before evidence is installed', async () => {
  let attempts = 0;
  const claim = { id: 'count', text: 'There are 9 users.', evidence: [{ sourceId: 'brief', quote: 'There are 9 users.' }], assumptions: [], dependsOn: [] };
  const result = await runTask({ prompt: 'How many users?', execution: 'extractive', sources: [{ id: 'brief', text: claim.text }] }, { complete: async request => {
    attempts++;
    if (attempts > 1) assert.ok(request.context.outputCorrection);
    return { value: { summary: 'Users', claims: attempts === 1 ? [claim, claim] : [claim], messages: [] } };
  } });
  assert.equal(attempts, 2);
  assert.equal(result.status, 'completed');
  assert.match(result.answer, /9 users/);
});

test('Ollama grammar omits large length limits while the prompt and validator retain them', async () => {
  const schema = JSON.stringify(z.toJSONSchema(findingSchema));
  const model = new ChatModel({
    baseUrl: 'http://localhost:11434/v1', model: 'fixture', provider: 'ollama',
    structuredOutput: true, strictStructuredOutput: true, ollamaFormat: 'schema',
    fetchImpl: async (url, options) => {
      assert.equal(url, 'http://localhost:11434/api/chat');
      const body = JSON.parse(options.body);
      assert.equal(body.stream, false);
      assert.equal(body.options.num_ctx, 8192);
      assert.equal(body.options.num_predict, 1500);
      const wire = body.format;
      assert.equal(wire.properties.summary.maxLength, undefined);
      assert.equal(wire.properties.claims.items.properties.id.maxLength, 100);
      assert.equal(wire.properties.claims.maxItems, undefined);
      assert.equal(wire.properties.summary.type, 'string');
      assert.deepEqual(wire.required, ['summary', 'claims', 'messages']);
      assert.ok(body.messages[0].content.includes(schema));
      return Response.json({ done_reason: 'stop', message: { content: JSON.stringify({ summary: 'x'.repeat(12001), claims: [], messages: [] }) }, prompt_eval_count: 10, eval_count: 20 });
    },
  });
  const result = await model.complete({ stage: 'specialist', context: {}, schema, maxOutputTokens: 1500 });
  assert.equal(findingSchema.safeParse(result.value).success, false);
  assert.equal(result.usage.total_tokens, 30);
});

test('Ollama refuses output generated at a saturated input context window', async () => {
  const model = new ChatModel({ baseUrl: 'http://localhost:11434/v1', model: 'fixture', provider: 'ollama',
    fetchImpl: async () => Response.json({ prompt_eval_count: 8192, message: { content: '{"answer":"Incomplete context"}' } }),
  });
  await assert.rejects(model.complete({ stage: 'baseline', context: {}, schema: '{}', maxOutputTokens: 100 }), error => error.code === 'MODEL_CONTEXT_TRUNCATED');
});

test('automatic Ollama tasks retain every team stage and serialize specialists', async () => {
  const fixture = new DemoModel();
  const stages = new Set();
  let active = 0;
  const result = await runTask({
    ...demoInput,
    prompt: 'Compare the pilot size and duration against the brief and recommend whether the facts are supported.',
    execution: 'auto',
  }, {
    provider: 'ollama',
    complete: async request => {
      stages.add(request.stage);
      assert.notEqual(request.stage, 'baseline');
        if (request.stage === 'specialist') {
          const wire = JSON.parse(request.schema);
          const contract = wire.properties?.claims ? wire : wire.anyOf.find(branch => branch.properties?.claims);
          assert.equal(contract.properties.claims.items.properties.assumptions.maxItems, 0);
          if (request.context.task.id === 'task2') {
            assert.equal(request.context.dependencies[0].finding, undefined);
            assert.ok(request.context.dependencies[0].premises.every(premise => premise.reference.startsWith('task1:') && premise.statement && premise.evidence.length));
          }
          assert.equal(++active, 1);
        await new Promise(resolve => setTimeout(resolve, 5));
        active--;
        request = { ...request, context: { ...request.context, task: { ...request.context.task, id: request.context.task.id === 'task1' ? 'size' : 'duration' } } };
      }
      const response = await fixture.complete(request);
        if (request.stage === 'planner') response.value.tasks.forEach((task, index) => { task.id = `task${index + 1}`; task.dependsOn = index ? ['task1'] : []; });
      return response;
    },
  });
  assert.equal(result.status, 'completed');
  for (const stage of ['planner', 'specialist', 'independent_reviewer', 'reviewer', 'synthesizer', 'final_auditor']) assert.ok(stages.has(stage), stage);
  assert.ok(result.finalAudit.every(s => s.accepted));
});

test('automatic local tasks without evidence cannot silently become a baseline answer', async () => {
  const result = await runTask({
    prompt: 'Compare four frameworks and recommend one for production.', execution: 'auto',
  }, {
    provider: 'ollama',
    complete: async request => {
      if (request.stage === 'planner') return { value: { criteria: ['Comparison'], tasks: [{ id: 'research', role: 'Research', instruction: 'Compare', dependsOn: [] }] } };
      assert.equal(request.stage, 'specialist');
      return { value: { summary: 'No sources supplied', claims: [], messages: [] } };
    },
  });
  assert.equal(result.status, 'limited');
  assert.equal(result.finalAudit.length, 0);
  assert.match(result.limitations.join(' '), /no evidence/);
});

test('truncated Ollama responses enter bounded format correction with explicit guidance', async () => {
  let attempts = 0;
  const model = new ChatModel({
    baseUrl: 'http://localhost:11434/v1', model: 'fixture', provider: 'ollama',
    structuredOutput: true, requestOptions: { num_ctx: 8192 },
    fetchImpl: async (_, options) => {
      const body = JSON.parse(options.body);
      assert.equal(body.options.num_ctx, 8192);
      if (++attempts === 1) return Response.json({ done_reason: 'length', message: { content: '{' } });
      assert.match(JSON.parse(body.messages[1].content).outputCorrection.instruction, /shorter/);
      return Response.json({ done_reason: 'stop', message: { content: JSON.stringify({ answer: 'A bounded answer.', limitations: [] }) } });
    },
  });
  const result = await runTask({ prompt: 'Answer briefly.', mode: 'baseline', limits: { maxModelRetries: 0 } }, model);
  assert.equal(attempts, 2);
  assert.equal(result.usage.calls, 2);
  assert.equal(result.status, 'completed');
  assert.ok(result.events.some(e => e.stage === 'model_failed' && e.errorCode === 'MODEL_OUTPUT_TRUNCATED'));
});

test('invalid claim dependencies are corrected before modifying the evidence graph', async () => {
  const fixture = new DemoModel();
  let attempts = 0;
  const result = await runTask({ ...demoInput, execution: 'sequential' }, { complete: async request => {
    const response = await fixture.complete(request);
    if (request.stage === 'specialist' && request.context.task.id === 'size') {
      if (++attempts === 1) response.value.claims[0].dependsOn = ['size'];
      else assert.match(request.context.outputCorrection.issues[0].message, /taskId:claimId/);
    }
    return response;
  } });
  assert.equal(attempts, 2);
  assert.equal(result.status, 'completed');
  assert.ok(result.evidence.every(c => c.status === 'supported'));
  assert.ok(result.events.some(e => e.stage === 'model_retry' && e.agent === 'specialist'));
});

test('Ollama excerpt IDs expand to exact quotes without changing the proposed claim', async () => {
  const model = new ChatModel({ baseUrl: 'http://localhost:11434/v1', model: 'fixture', provider: 'ollama', structuredOutput: true, ollamaFormat: 'json',
    fetchImpl: async (_, options) => {
      const body = JSON.parse(options.body);
      const context = JSON.parse(body.messages[1].content);
      assert.equal(context.sources[0].text, undefined);
      assert.deepEqual(context.sources[0].excerpts, [{ id: 'e1', text: 'First fact.' }, { id: 'e2', text: 'Second fact.' }]);
      assert.equal(body.format, 'json');
      assert.match(body.messages[0].content, /"enum":\["e1","e2"\]/);
      return Response.json({ done_reason: 'stop', message: { content: JSON.stringify({ summary: 'Analysis', claims: [{ id: 'c1', text: 'An unsupported inference that still needs review.', evidence: ['e2'], assumptions: [], dependsOn: [] }], messages: [] }) } });
    },
  });
  const { value } = await model.complete({ stage: 'specialist', context: { sources: [{ id: 'brief', text: 'First fact.\nSecond fact.' }] }, schema: JSON.stringify(z.toJSONSchema(findingSchema)), maxOutputTokens: 1000 });
  assert.deepEqual(value.claims[0].evidence, [{ sourceId: 'brief', quote: 'Second fact.' }]);
  assert.match(value.claims[0].text, /unsupported inference/);
  assert.ok(findingSchema.safeParse(value).success);
});

test('Ollama cannot invent an excerpt reference', async () => {
  const model = new ChatModel({ baseUrl: 'http://localhost:11434/v1', model: 'fixture', provider: 'ollama', structuredOutput: true,
    fetchImpl: async () => Response.json({ done_reason: 'stop', message: { content: JSON.stringify({ claims: [{ evidence: ['e999'] }] }) } }),
  });
  await assert.rejects(() => model.complete({ stage: 'specialist', context: { sources: [{ id: 'brief', text: 'Fact.' }] }, schema: JSON.stringify(z.toJSONSchema(findingSchema)), maxOutputTokens: 1000 }), error => error.format === true);
});

test('local Research selects verbatim premises and cannot inject generated facts', async () => {
  let injected;
  const model = new ChatModel({ baseUrl: 'http://localhost:11434/v1', model: 'fixture', provider: 'ollama', structuredOutput: true,
    fetchImpl: async (_, options) => {
      const body = JSON.parse(options.body);
      const slots = body.format.properties.claims;
      assert.deepEqual(slots.required, ['source', 'other']);
      assert.deepEqual(slots.properties.source.anyOf[0].enum, ['e1', 'e2']);
      return Response.json({ message: { content: JSON.stringify({ summary: 'Selected evidence', claims: { source: injected === 'text' ? { text: 'An invented recommendation.' } : injected === 'wrong_source' ? 'e3' : 'e2', other: null }, messages: [] }) } });
    },
  });
  const request = { stage: 'specialist', context: { crewAgent: { id: 'research' }, sources: [{ id: 'source', text: 'First premise.\nThis is an estimate, not a measured outcome.' }, { id: 'other', text: 'An unrelated fact.' }] }, schema: JSON.stringify(z.toJSONSchema(findingSchema)), maxOutputTokens: 1000 };
  const { value } = await model.complete(request);
  assert.equal(value.claims[0].text, 'This is an estimate, not a measured outcome.');
  assert.equal(value.claims[0].text, value.claims[0].evidence[0].quote);
  assert.equal(value.claims[0].kind, 'fact');
  assert.ok(findingSchema.safeParse(value).success);
  assert.equal(value.claims.length, 1);
  assert.equal(value.claims[0].id, 'premise1');
  for (injected of ['text', 'wrong_source']) await assert.rejects(model.complete(request), error => error.format === true);
});

test('local Analysis places conclusions in claims rather than an unreleased summary', async () => {
  const model = new ChatModel({ baseUrl: 'http://localhost:11434/v1', model: 'fixture', provider: 'ollama', structuredOutput: true,
    fetchImpl: async (_, options) => {
      const body = JSON.parse(options.body);
      assert.equal(body.format.properties.summary, undefined);
      return Response.json({ message: { content: JSON.stringify({ claims: [{ id: 'decision', text: 'Assessment: choose A if minimizing stated cost.', kind: 'assessment', evidence: ['e1'], assumptions: [], dependsOn: [] }], messages: [] }) } });
    },
  });
  const { value } = await model.complete({ stage: 'specialist', context: { crewAgent: { id: 'analysis' }, sources: [{ id: 'source', text: 'A costs less than B.' }] }, schema: JSON.stringify(z.toJSONSchema(findingSchema)), maxOutputTokens: 1000 });
  assert.equal(value.summary, '');
  assert.equal(value.claims[0].text, 'Assessment: choose A if minimizing stated cost.');
  assert.ok(findingSchema.safeParse(value).success);
});
