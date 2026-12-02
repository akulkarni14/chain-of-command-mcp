import test from 'node:test';
import assert from 'node:assert/strict';
import { runTask } from '../src/engine.js';
import { DemoModel, demoInput } from '../src/demo-model.js';

test('call and token ceilings preserve an audited partial answer when repair cannot fit', async () => {
  for (const limits of [{ maxCalls: 7 }, { maxTotalOutputTokens: 7 * 1500 }]) {
    const result = await runTask({ ...demoInput, limits }, new DemoModel());
    assert.equal(result.status, 'completed');
    assert.match(result.answer, /4 weeks/); assert.doesNotMatch(result.answer, /25 users/);
    assert.ok(result.events.some(e => e.stage === 'budget_preserved'));
    assert.ok(result.usage.calls <= 7);
  }
});

test('targeted unmet criterion repairs only its responsible specialist', async () => {
  const fixture = new DemoModel(); let reviewed = false;
  const result = await runTask(demoInput, { complete: async req => {
    const response = await fixture.complete(req);
    if (req.stage === 'reviewer' && !reviewed) {
      reviewed = true;
      response.value.criterionChecks[0] = { index: 0, addressed: false, claimIds: [], taskIds: ['size'], reason: 'Size needs correction.' };
    }
    return response;
  } });
  assert.equal(result.status, 'completed');
  assert.equal(fixture.attempts.get('duration'), 1);
  assert.deepEqual(result.events.find(e => e.stage === 'repair').taskIds, ['size']);
});

test('repeated unchanged findings stop repair before the round limit', async () => {
  const fixture = new DemoModel();
  const result = await runTask({ ...demoInput, limits: { maxRepairRounds: 5, maxCalls: 60, maxTotalOutputTokens: 90000 } }, { complete: async req => {
    if (req.stage === 'specialist' && req.context.task.id === 'size') fixture.attempts.set('size', 0);
    return fixture.complete(req);
  } });
  assert.equal(result.status, 'completed');
  assert.equal(result.events.filter(e => e.stage === 'repair').length, 1);
  assert.ok(result.events.some(e => e.stage === 'repair_stalled'));
  assert.doesNotMatch(result.answer, /25 users/);
});

test('repair tool loops roll back to reviewed evidence without spending audit reserve', async () => {
  const fixture = new DemoModel();
  const result = await runTask({ ...demoInput, limits: { maxCalls: 9 } }, { complete: async req => {
    if (req.stage === 'specialist' && req.context.feedback) return { value: { toolRequests: [{ name: 'calculate', expression: '1+1' }] } };
    return fixture.complete(req);
  } });
  assert.equal(result.status, 'completed');
  assert.ok(result.events.some(e => e.stage === 'repair_rolled_back'));
  assert.match(result.answer, /4 weeks/); assert.doesNotMatch(result.answer, /25 users/);
  assert.ok(result.usage.calls <= 9);
  assert.equal(result.evidence.find(c => c.taskId === 'size').status, 'unresolved');
});

test('unknown repair targets fail explicitly', async () => {
  const fixture = new DemoModel();
  const result = await runTask(demoInput, { complete: async req => {
    const response = await fixture.complete(req);
    if (req.stage === 'reviewer') response.value.targetedIssues = [{ taskIds: ['invented'], reason: 'Check this.' }];
    return response;
  } });
  assert.equal(result.status, 'failed'); assert.match(result.limitations.join(' '), /Unknown repair task/);
});
