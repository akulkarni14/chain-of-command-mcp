import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { runIntegratedTask } from '../src/workflow.js';
import { DemoModel, demoInput } from '../src/demo-model.js';
import { ModelError } from '../src/model.js';
import { CrewModel } from '../src/crew-model.js';

const available = existsSync(new URL(process.platform === 'win32' ? '../.venv/Scripts/python.exe' : '../.venv/bin/python', import.meta.url));

test('fixed specialist identities follow plan order, not execution order', () => {
  const model = new CrewModel(new DemoModel());
  const plan = [{ id: 'facts' }, { id: 'decision' }];
  assert.equal(model.identity('specialist', { plan, task: plan[1] }), 'analysis');
  assert.equal(model.identity('specialist', { plan, task: plan[0] }), 'research');
  assert.equal(model.identity('specialist', { plan, task: plan[1] }), 'analysis');
});

test('worker rejects overlapping assignments without replacing the active request', { skip: !available }, async () => {
  const model = new CrewModel(new DemoModel());
  const controller = new AbortController();
  const request = { stage: 'planner', context: {}, schema: '{}', signal: controller.signal };
  const pending = model.complete(request);
  try {
    await assert.rejects(model.complete(request), /active assignment/);
    controller.abort(new Error('Test cancellation'));
    await assert.rejects(pending, /Test cancellation/);
  } finally { model.close(); }
});

test('CrewAI preserves targeted repair and rejects unsupported evidence', { skip: !available, timeout: 90000 }, async () => {
  const model = new DemoModel();
  const result = await runIntegratedTask(demoInput, model, () => {}, undefined, { crewai: true });
  assert.equal(result.status, 'completed', result.limitations.join('; '));
  assert.equal(model.attempts.get('size'), 2);
  assert.equal(model.attempts.get('duration'), 1);
  assert.doesNotMatch(result.answer, /25 users/);
  assert.match(result.answer, /20 users/);
  assert.equal(result.workflowValidation.errorFree, true);
  assert.ok(result.usage.calls <= 12);
});

test('provider retries through CrewAI cannot exceed the physical call budget', { skip: !available, timeout: 90000 }, async () => {
  let calls = 0;
  const provider = { complete: async () => { calls++; throw new ModelError('Transient test failure', { retryable: true }); } };
  const result = await runIntegratedTask({ ...demoInput, limits: { maxCalls: 1 } }, provider, () => {}, undefined, { crewai: true });
  assert.equal(result.status, 'limited');
  assert.equal(calls, 1);
  assert.equal(result.usage.calls, 1);
  assert.equal(result.workflowValidation.passed, false);
});

test('real CrewAI worker executes five reusable agents through evidence validation', { skip: !available, timeout: 90000 }, async () => {
  const provider = new DemoModel();
  // Accurate first pass so this asserts the normal seven-call path.
  provider.attempts.set('size', 1);
  let independent = false;
  const complete = provider.complete.bind(provider);
  provider.complete = request => {
    if (request.stage === 'independent_reviewer') {
      independent = true;
      assert.equal(request.context.findings, undefined);
      assert.equal(request.context.claims, undefined);
    }
    return complete(request);
  };
  const result = await runIntegratedTask({ ...demoInput, limits: { maxRepairRounds: 0, maxMessageRounds: 0 } }, provider, () => {}, undefined, { crewai: true });
  assert.equal(result.status, 'completed', result.limitations.join('; '));
  assert.equal(result.usage.calls, 7);
  assert.equal(independent, true);
  assert.equal(Object.keys(result.agents).length, 5);
  const done = result.events.filter(e => e.stage === 'crew_assignment_completed');
  assert.equal(done.length, 7);
  assert.equal(new Set(done.map(e => e.agentId)).size, 5);
  assert.ok(result.events.every((e, i, all) => i === 0 || e.elapsedMs >= all[i - 1].elapsedMs));
  assert.ok(result.finalAudit.every(s => s.accepted));
  assert.match(result.answer, /20 users/);
  assert.equal(result.workflowValidation.passed, true);
});

test('CrewAI cancellation stops the Python worker and returns a limited result', { skip: !available, timeout: 15000 }, async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 100);
  try {
    const result = await runIntegratedTask(demoInput, new DemoModel(), () => {}, controller.signal, { crewai: true });
    assert.equal(result.status, 'limited');
    assert.equal(result.finalAudit.length, 0);
    assert.equal(result.workflowValidation.passed, false);
  } finally { clearTimeout(timer); }
});
