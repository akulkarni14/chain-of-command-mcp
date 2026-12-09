import test from 'node:test';
import assert from 'node:assert/strict';
import { runTask } from '../src/engine.js';
import { DemoModel, demoInput } from '../src/demo-model.js';
import { ChatModel, ModelError } from '../src/model.js';
import { assessCoverage } from '../src/coverage.js';

test('coverage rejects invented references and never treats omitted checks as covered', () => {
  const checks = [{ index: 0, addressed: true, claimIds: ['a:fact'], reason: 'Supported.' }];
  const all = new Set(['a:fact']);
  assert.equal(assessCoverage(['First', 'Second'], checks, all, all)[1].status, 'not_assessed');
  assert.equal(assessCoverage(['First'], checks, new Set(), all)[0].status, 'incomplete');
  assert.throws(() => assessCoverage(['First'], [...checks, ...checks], all, all), /duplicate/);
  assert.throws(() => assessCoverage(['First'], checks, all, new Set()), /Unknown claim/);
});

test('final audit rejection also removes acceptance-criterion coverage', async () => {
  const fixture = new DemoModel();
  const result = await runTask(demoInput, { complete: async req => {
    if (req.stage === 'final_auditor') return { value: { verdicts: req.context.statements.map((_, index) => ({ index, supported: false, reason: 'Unsupported by the supplied evidence.' })) } };
    return fixture.complete(req);
  } });
  assert.equal(result.status, 'completed');
  assert.equal(result.coverage[0].status, 'incomplete');
  assert.match(result.answer, /No supported answer/);
});

test('missing requested work triggers repair even when existing claims pass', async () => {
  const fixture = new DemoModel(); let reviews = 0;
  const result = await runTask(demoInput, { complete: async req => {
    const response = await fixture.complete(req);
    if (req.stage === 'reviewer' && ++reviews === 1) {
      response.value.verdicts.forEach(v => { v.supported = true; });
      response.value.criterionChecks[0].addressed = false;
      response.value.criterionChecks[0].reason = 'Requested comparison is missing.';
    }
    return response;
  } });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.events.find(e => e.stage === 'repair').taskIds.sort(), ['duration', 'size']);
  assert.equal(result.coverage[0].status, 'covered');
});

test('cancellation interrupts retry backoff', async () => {
  const controller = new AbortController();
  const result = await runTask(demoInput, { complete: async () => { throw new ModelError('Temporary failure', { retryable: true }); } }, event => {
    if (event.stage === 'model_retry') controller.abort();
  }, controller.signal);
  assert.equal(result.status, 'limited'); assert.equal(result.usage.calls, 1);
});

test('invalid schema is corrected once with all attempts charged', async () => {
  let attempts = 0;
  const result = await runTask({ ...demoInput, mode: 'baseline' }, { complete: async req => {
    if (++attempts === 1) return { value: { wrong: true }, usage: { total_tokens: 7 } };
    assert.ok(req.context.outputCorrection.issues.length);
    return { value: { answer: '20 users.' }, usage: { total_tokens: 9 } };
  } });
  assert.equal(result.status, 'completed');
  assert.equal(result.usage.calls, 2); assert.equal(result.usage.reportedTotalTokens, 16);
  assert.equal(result.events.filter(e => e.stage === 'model_retry').length, 1);
});

test('retries cannot exceed global budget or transient retry ceiling', async () => {
  const budgeted = await runTask({ ...demoInput, limits: { maxCalls: 1 } }, { complete: async () => ({ value: {} }) });
  assert.equal(budgeted.usage.calls, 1);
  assert.notEqual(budgeted.status, 'completed');

  let transientCalls = 0;
  const noTransientRetries = await runTask({ ...demoInput, mode: 'baseline', limits: { maxModelRetries: 0 } }, { complete: async () => {
    transientCalls++;
    throw new ModelError('Provider unavailable', { retryable: true });
  } });
  assert.equal(transientCalls, 1);
  assert.equal(noTransientRetries.status, 'failed');
});

test('one format fallback remains available when provider retries are disabled', async () => {
  let attempts = 0;
  const result = await runTask({ ...demoInput, mode: 'baseline', limits: { maxModelRetries: 0 } }, { complete: async request => {
    attempts++;
    if (attempts === 1) {
      const error = new ModelError('Generated JSON did not match the schema', { format: true });
      error.code = 'MODEL_INVALID_JSON';
      throw error;
    }
    assert.ok(request.context.outputCorrection);
    return { value: { answer: 'Recovered safely.', limitations: [] } };
  } });
  assert.equal(result.status, 'completed');
  assert.equal(attempts, 2);
});

test('malformed planner output falls back to one validated consolidated task', async () => {
  let plannerAttempts = 0, specialistRan = false;
  const result = await runTask({ ...demoInput, limits: { maxModelRetries: 0, maxRepairRounds: 0, maxMessageRounds: 0 } }, { complete: async request => {
    if (request.stage === 'planner') {
      plannerAttempts++;
      const error = new ModelError('Provider could not generate the plan JSON', { format: true });
      error.code = 'MODEL_INVALID_JSON';
      throw error;
    }
    if (request.stage === 'specialist') {
      specialistRan = true;
      assert.equal(request.context.task.id, 'task1');
      return { value: { summary: 'No supported findings.', claims: [], messages: [] } };
    }
    throw new Error(`Unexpected stage ${request.stage}`);
  } });
  assert.equal(plannerAttempts, 2);
  assert.equal(specialistRan, true);
  assert.equal(result.plan.tasks.length, 1);
  assert.equal(result.events.filter(event => event.stage === 'planner_fallback').length, 1);
  assert.equal(result.status, 'limited');
});

test('transient provider errors retry but authentication errors do not', async () => {
  for (const retryable of [true, false]) {
    let attempts = 0;
    const result = await runTask({ ...demoInput, mode: 'baseline' }, { complete: async () => {
      if (++attempts === 1) throw new ModelError('Provider unavailable', { retryable });
      return { value: { answer: 'Recovered.' } };
    } });
    assert.equal(attempts, retryable ? 2 : 1);
    assert.equal(result.status, retryable ? 'completed' : 'failed');
  }
});

test('peer replies are delivered once and repeated messages are suppressed', async () => {
  const fixture = new DemoModel(); let replySeen = false, previousSeen = false;
  const result = await runTask(demoInput, { complete: async req => {
    const response = await fixture.complete(req);
    if (req.stage === 'specialist') {
      if (req.context.task.id === 'size') {
        response.value.messages = [{ to: 'duration', text: 'Verify duration.' }];
        if (req.context.inbox.length) { replySeen = true; previousSeen = !!req.context.priorFinding; }
      } else if (req.context.inbox.length) response.value.messages = [{ to: 'size', text: 'Duration verified.' }];
    }
    return response;
  } });
  assert.equal(result.status, 'completed'); assert.ok(replySeen && previousSeen);
  assert.equal(result.messages.length, 2); assert.ok(result.messages.every(m => m.delivered));
  assert.equal(result.events.filter(e => e.stage === 'message_delivered').length, 2);
});

test('unread messages remain visible when discussion is disabled', async () => {
  const fixture = new DemoModel();
  const result = await runTask({ ...demoInput, ablation: 'no_repair', limits: { maxMessageRounds: 0 } }, { complete: async req => {
    const response = await fixture.complete(req);
    if (req.stage === 'specialist' && req.context.task.id === 'size') response.value.messages = [{ to: 'duration', text: 'Check duration.' }];
    return response;
  } });
  assert.ok(result.limitations.some(s => s.includes('undelivered')));
});

test('independent attempt cannot see specialist-generated tool evidence', async () => {
  const fixture = new DemoModel(); let requested = false, checked = false;
  const result = await runTask(demoInput, { complete: async req => {
    if (req.stage === 'specialist' && !requested) { requested = true; return { value: { toolRequests: [{ name: 'calculate', expression: '2+2' }] } }; }
    if (req.stage === 'independent_reviewer') { checked = true; assert.deepEqual(req.context.sources, demoInput.sources); }
    return fixture.complete(req);
  } });
  assert.equal(result.status, 'completed'); assert.ok(checked); assert.equal(result.sources.length, 2);
});

test('adapter accepts a complete JSON fence and rejects ambiguous endpoints', async () => {
  const model = new ChatModel({ baseUrl: 'http://localhost/v1', model: 'fixture', fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '```json\n{"answer":"ok"}\n```' } }] }) }) });
  assert.deepEqual((await model.complete({ stage: 'baseline', context: {}, schema: '{}', maxOutputTokens: 64 })).value, { answer: 'ok' });
  assert.throws(() => new ChatModel({ baseUrl: 'https://example.com/v1?key=secret', model: 'x' }), /Invalid/);
});
