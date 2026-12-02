import test from 'node:test';
import assert from 'node:assert/strict';
import { runTask } from '../src/engine.js';
import { DemoModel, demoInput } from '../src/demo-model.js';

function wrap(intercept) {
  const fixture = new DemoModel();
  return { complete: async req => (await intercept(req)) ?? fixture.complete(req) };
}

test('adaptive planner adds a specialist and keeps original valid work', async () => {
  let newSpecialist = false;
  const result = await runTask(demoInput, wrap(async req => {
    if (req.stage === 'adaptive_planner') return { value: { tasks: [{ id: 'extra', role: 'Fact checker', instruction: 'Verify pilot count', dependsOn: ['size'] }], reason: 'A focused check is needed.' } };
    if (req.stage === 'specialist' && req.context.task.id === 'extra') {
      newSpecialist = true;
      return { value: { summary: 'Verified', claims: [{ id: 'count', text: 'The pilot has 20 users.', evidence: [{ sourceId: 'brief', quote: 'The pilot has 20 users.' }], assumptions: [], dependsOn: ['size:fact'] }], messages: [] } };
    }
  }));
  assert.equal(result.status, 'completed'); assert.ok(newSpecialist);
  assert.equal(result.plan.tasks.length, 3);
  assert.equal(result.events.filter(e => e.stage === 'specialist_completed' && e.taskId === 'duration').length, 1);
});

test('adaptive planner cannot reuse IDs or exceed team size', async () => {
  for (const ids of [['size'], ['a', 'b', 'c']]) {
    const result = await runTask(demoInput, wrap(async req => {
      if (req.stage === 'adaptive_planner') return { value: { tasks: ids.map(id => ({ id, role: 'Check', instruction: 'Verify', dependsOn: [] })), reason: 'Extra checks' } };
    }));
    assert.equal(result.status, 'failed'); assert.ok(result.plan.tasks.length <= 4);
  }
});

test('final audit rejects invented prose even with an existing supported citation', async () => {
  const result = await runTask(demoInput, wrap(async req => {
    if (req.stage === 'synthesizer') return { value: { statements: [{ text: 'The pilot has 2000 users.', claimIds: ['size:fact'] }], limitations: [] } };
    if (req.stage === 'final_auditor') return { value: { verdicts: [{ index: 0, supported: false, reason: 'Source says 20.' }] } };
  }));
  assert.equal(result.status, 'completed'); assert.doesNotMatch(result.answer, /2000/);
  assert.equal(result.finalAudit[0].accepted, false);
});

test('missing audit verdicts and unknown references are never accepted', async () => {
  const result = await runTask(demoInput, wrap(async req => {
    if (req.stage === 'synthesizer') return { value: { statements: [{ text: 'Invented.', claimIds: ['unknown:fact'] }, { text: '20 users.', claimIds: ['size:fact'] }], limitations: [] } };
    if (req.stage === 'final_auditor') return { value: { verdicts: [{ index: 0, supported: true, reason: 'Incorrect approval' }] } };
  }));
  assert.ok(result.finalAudit.every(v => !v.accepted));
});

test('tight budget skips optional adaptation and preserves the final audit', async () => {
  const result = await runTask({ ...demoInput, limits: { maxCalls: 9 } }, new DemoModel());
  assert.equal(result.status, 'completed'); assert.match(result.answer, /20 users/);
  assert.equal(result.usage.calls, 9);
  assert.ok(result.finalAudit.every(s => s.accepted));
  assert.ok(!result.events.some(e => e.stage === 'adaptive_planner'));
});

test('audit failure never releases an unaudited draft', async () => {
  const result = await runTask({ ...demoInput, limits: { maxCalls: 9 } }, wrap(async req => {
    if (req.stage === 'final_auditor') return { value: {} };
  }));
  assert.equal(result.status, 'limited'); assert.doesNotMatch(result.answer, /20 users/);
});

test('ablations remove review or repair as requested', async () => {
  const noReview = await runTask({ ...demoInput, ablation: 'no_review' }, new DemoModel());
  assert.equal(noReview.status, 'completed'); assert.equal(noReview.reviews.length, 0);
  assert.ok(!noReview.events.some(e => ['reviewer', 'final_auditor', 'independent_reviewer'].includes(e.stage)));
  assert.ok(noReview.evidence.some(c => c.status === 'unchecked'));
  const noRepair = await runTask({ ...demoInput, ablation: 'no_repair' }, new DemoModel());
  assert.equal(noRepair.status, 'completed'); assert.ok(!noRepair.events.some(e => e.stage === 'repair'));
  assert.ok(noRepair.evidence.some(c => c.status === 'unresolved'));
});

test('baseline self-refinement stops at shared budget without discarding the last answer', async () => {
  const result = await runTask({ ...demoInput, mode: 'baseline', baselinePasses: 20, limits: { maxCalls: 3 } }, new DemoModel());
  assert.equal(result.status, 'completed'); assert.equal(result.usage.calls, 3); assert.match(result.answer, /20 users/);
});
