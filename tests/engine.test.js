import test from 'node:test';
import assert from 'node:assert/strict';
import { runTask } from '../src/engine.js';
import { EvidenceGraph, validatePlan } from '../src/graph.js';
import { ChatModel } from '../src/model.js';
import { DemoModel, demoInput } from '../src/demo-model.js';

test('review repairs the wrong specialist and preserves unaffected work', async () => {
  const model = new DemoModel();
  const result = await runTask(demoInput, model);
  assert.equal(result.status, 'completed');
  assert.equal(model.attempts.get('size'), 2);
  assert.equal(model.attempts.get('duration'), 1);
  assert.ok(result.evidence.every(c => c.status === 'supported'));
  assert.deepEqual(result.events.find(e => e.stage === 'repair').taskIds, ['size']);
});

test('auto keeps compact providers on the full team workflow', async () => {
  const model = new DemoModel();
  model.preferCompact = true;
  const result = await runTask({ ...demoInput, execution: 'auto' }, model);
  assert.equal(result.status, 'completed');
  assert.ok(result.events.some(event => event.stage === 'planner'));
  assert.ok(result.events.some(event => event.stage === 'independent_reviewer'));
  assert.ok(result.events.some(event => event.stage === 'final_audited'));
  assert.equal(result.events.some(event => event.execution === 'extractive'), false);
});

test('independent reviewer never receives specialist answers', async () => {
  const fixture = new DemoModel(); let checked = false;
  const model = { complete: async req => {
    if (req.stage === 'independent_reviewer') {
      checked = true;
      assert.deepEqual(Object.keys(req.context).sort(), ['availableTools', 'criteria', 'prompt', 'sources']);
    }
    return fixture.complete(req);
  } };
  await runTask(demoInput, model); assert.ok(checked);
});

test('synthesis receives reviewed coverage after repairs', async () => {
  const fixture = new DemoModel(); let received;
  const result = await runTask(demoInput, { complete: async request => {
    if (request.stage === 'synthesizer') received = request.context.coverage;
    return fixture.complete(request);
  } });
  assert.equal(result.status, 'completed');
  assert.deepEqual(received, result.reviews.at(-1).coverage);
  assert.ok(received.length && received.every(item => item.status === 'covered' && item.claimIds.length));
});

test('parallel specialists both start before either finishes', async () => {
  const fixture = new DemoModel(); let started = 0, release;
  const gate = new Promise(resolve => release = resolve);
  const result = await runTask(demoInput, { complete: async req => {
    if (req.stage === 'specialist' && !req.context.feedback) {
      if (++started === 2) release();
      await gate;
    }
    return fixture.complete(req);
  } });
  assert.equal(result.status, 'completed'); assert.equal(started, 2);
});

test('missing evidence cannot be approved and invalidates dependent claims', () => {
  const graph = new EvidenceGraph([{ id: 's', text: 'Actual evidence.' }]);
  graph.replace('a', { claims: [
    { id: 'root', text: 'Invented', evidence: [{ sourceId: 's', quote: 'Fake quote' }], assumptions: [], dependsOn: [] },
    { id: 'child', text: 'Dependent', evidence: [{ sourceId: 's', quote: 'Actual evidence.' }], assumptions: [], dependsOn: ['a:root'] },
  ] });
  graph.checkStructure();
  graph.review(['a:root', 'a:child'].map(claimId => ({ claimId, supported: true, reason: 'OK' })));
  assert.ok(graph.snapshot().every(c => c.status === 'unresolved'));
});

test('planner rejects cycles and missing dependencies', () => {
  assert.throws(() => validatePlan({ tasks: [{ id: 'a', dependsOn: ['a'] }] }, 4), /cyclic/);
  assert.throws(() => validatePlan({ tasks: [{ id: 'a', dependsOn: ['missing'] }] }, 4), /unknown/);
});

for (const maxAgents of [1, 2, 4]) {
  test(`planner contract and server validation enforce a ${maxAgents}-specialist limit`, async () => {
    const fixture = new DemoModel();
    let schemaLimit, contextLimit, plannerHasTools;
    const model = {
      complete: async request => {
        if (request.stage === 'planner') {
        const schema = JSON.parse(request.schema);
        schemaLimit = schema.properties?.tasks?.maxItems ?? schema.anyOf?.find(candidate => candidate.properties?.tasks)?.properties.tasks.maxItems;
        contextLimit = request.context.maxAgents;
        plannerHasTools = Object.hasOwn(request.context, 'availableTools');
          const allTasks = [
            { id: 'size', role: 'Pilot analyst', instruction: 'Find pilot size and duration when assigned alone.', dependsOn: [] },
            { id: 'duration', role: 'Schedule analyst', instruction: 'Find pilot duration.', dependsOn: [] },
            { id: 'scope', role: 'Scope analyst', instruction: 'Check scope.', dependsOn: [] },
            { id: 'constraints', role: 'Constraint analyst', instruction: 'Check constraints.', dependsOn: [] },
          ];
          return { value: { criteria: ['Report the pilot size and duration accurately'], tasks: allTasks.slice(0, maxAgents) }, usage: { total_tokens: 1 } };
        }
        return fixture.complete(request);
      },
    };
    const result = await runTask({ ...demoInput, limits: { maxAgents, maxRepairRounds: 0, maxMessageRounds: 0 } }, model);
    assert.equal(schemaLimit, maxAgents);
    assert.equal(contextLimit, maxAgents);
    assert.equal(plannerHasTools, false);
    assert.ok(result.plan.tasks.length <= maxAgents);
    assert.throws(() => validatePlan({ tasks: Array.from({ length: maxAgents + 1 }, (_, i) => ({ id: `t${i}`, dependsOn: [] })) }, maxAgents), /exceeds specialist limit/);
  });
}

test('call budgets are enforced across parallel workers', async () => {
  const result = await runTask({ ...demoInput, limits: { maxCalls: 2 } }, new DemoModel());
  assert.equal(result.status, 'limited'); assert.equal(result.usage.calls, 2);
  assert.match(result.limitations.join(' '), /budget/);
});

test('output reservations never exceed the total budget', async () => {
  const result = await runTask({ ...demoInput, limits: { maxTotalOutputTokens: 1600, maxOutputTokens: 1500 } }, new DemoModel());
  assert.equal(result.status, 'limited'); assert.equal(result.usage.reservedOutputTokens, 1600);
});

test('deadline returns partial result even if provider ignores abort signal', async () => {
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const result = await runTask({ ...demoInput, limits: { timeoutMs: 100 } }, { complete: () => new Promise(() => {}) });
    assert.equal(result.status, 'limited');
    assert.match(result.limitations.join(' '), /deadline/);
  } finally { clearInterval(keepAlive); }
});

test('malformed planner output uses the bounded plan fallback and remains explicit', async () => {
  const result = await runTask(demoInput, { complete: async () => ({ value: { tasks: [] } }) });
  assert.equal(result.status, 'limited'); assert.equal(result.evidence.length, 0);
  assert.equal(result.events.filter(event => event.stage === 'planner_fallback').length, 1);
  assert.match(result.limitations.join(' '), /Planner output was malformed/);
});

test('baseline uses one call and the same supplied sources', async () => {
  const result = await runTask({ ...demoInput, mode: 'baseline' }, { complete: async req => {
    assert.equal(req.stage, 'baseline'); assert.deepEqual(req.context.sources, demoInput.sources);
    return { value: { answer: '20 users, 4 weeks.', limitations: [] } };
  } });
  assert.equal(result.status, 'completed'); assert.equal(result.usage.calls, 1);
});

test('peer messages reach a specialist inbox during the communication pass', async () => {
  const fixture = new DemoModel(); let sawMessage = false, sent = false;
  const result = await runTask(demoInput, { complete: async req => {
    const response = await fixture.complete(req);
    if (req.stage === 'specialist' && req.context.task.id === 'size' && !sent) {
      sent = true; response.value.messages.push({ to: 'duration', text: 'Please verify the duration.' });
    }
    if (req.stage === 'specialist' && req.context.task.id === 'duration' && req.context.inbox.length) sawMessage = true;
    return response;
  } });
  assert.equal(result.status, 'completed'); assert.ok(sawMessage);
});

test('HTTP adapter passes auth, signal and token ceiling without exposing error bodies', async () => {
  const controller = new AbortController();
  const model = new ChatModel({ baseUrl: 'http://localhost:8000/v1', model: 'test', apiKey: 'test-secret', fetchImpl: async (url, options) => {
    assert.equal(url, 'http://localhost:8000/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer test-secret');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.signal.aborted, false);
    assert.equal(JSON.parse(options.body).max_tokens, 100);
    return { ok: false, status: 401 };
  } });
  await assert.rejects(() => model.complete({ stage: 'planner', context: {}, schema: '{}', maxOutputTokens: 100, signal: controller.signal }), /HTTP 401/);
});

test('rate limit waits respect provider delay without adding repair rounds', async () => {
  const { ModelError } = await import('../src/model.js');
  let calls=0; const start=Date.now();
  const result=await runTask({...demoInput,mode:'baseline',limits:{maxRepairRounds:0}}, {complete:async()=>{
    if (++calls===1) {const e=new ModelError('rate limit',{retryable:true});e.code='HTTP_429';e.retryAfterMs=300;throw e;}
    assert.ok(Date.now()-start>=280);return {value:{answer:'ok',limitations:[]}};
  }});
  assert.equal(result.status,'completed');assert.equal(calls,2);
  assert.ok(result.events.some(e=>e.stage==='model_retry_wait' && e.waitMs===300));
});
test('rate limit longer than deadline returns limited without repeated requests', async () => {
  const { ModelError } = await import('../src/model.js');let calls=0;
  const result=await runTask({...demoInput,mode:'baseline',limits:{timeoutMs:1000}}, {complete:async()=>{
    calls++;const e=new ModelError('rate limit',{retryable:true});e.retryAfterMs=5000;throw e;
  }});
  assert.equal(result.status,'limited');assert.equal(calls,1);
});
test('entirely uncited specialists are withheld before reviewer calls', async () => {
  const fixture=new DemoModel();let reviewerCalls=0;
  const result=await runTask({...demoInput,limits:{maxRepairRounds:0}}, {complete:async request=>{
    if(request.stage.includes('reviewer')) reviewerCalls++;
    const response=await fixture.complete(request);
    if(request.stage==='specialist') for(const claim of response.value.claims) claim.evidence=[];
    return response;
  }});
  assert.equal(result.status,'limited');assert.equal(reviewerCalls,0);
  assert.ok(result.evidence.every(c=>c.status==='unresolved'));
  assert.ok(result.limitations.some(s=>s.includes('supplied no evidence')));
});

test('empty specialist findings stop before peer discussion or review', async () => {
  const fixture = new DemoModel(); let calls = 0;
  const result = await runTask({ ...demoInput, sources: [], limits: { maxMessageRounds: 2, maxRepairRounds: 0 } }, {
    complete: async request => {
      calls++;
      const response = await fixture.complete(request);
      if (request.stage === 'specialist') response.value = { ...response.value, claims: [], messages: [] };
      return response;
    },
  });
  assert.equal(result.status, 'limited');
  assert.equal(calls, 3);
  assert.equal(result.finalAudit.length, 0);
  assert.ok(result.limitations.some(message => message.includes('supplied no evidence')));
});

test('one exhausted specialist does not discard another specialist result', async () => {
  const fixture = new DemoModel();
  const result = await runTask({ ...demoInput, limits: { maxRepairRounds: 0, maxMessageRounds: 0 } }, {
    complete: async request => {
      if (request.stage === 'specialist' && request.context.task.id === 'size') {
        const error = new ModelError('invalid specialist output', { format: true });
        error.code = 'MODEL_INVALID_JSON';
        throw error;
      }
      return fixture.complete(request);
    },
  });
  assert.equal(result.status, 'completed');
  assert.ok(result.evidence.some(claim => claim.taskId === 'duration'));
  assert.ok(result.events.some(event => event.stage === 'specialist_failed' && event.taskId === 'size'));
  assert.ok(result.limitations.some(message => message.includes('remaining agents continued')));
});
