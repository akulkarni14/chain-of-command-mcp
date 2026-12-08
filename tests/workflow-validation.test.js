import test from 'node:test';
import assert from 'node:assert/strict';
import { validateWholeWorkflow } from '../src/workflow-validation.js';

const good = () => ({ status: 'completed',
  events: [['lead','planner'],['research','specialist'],['analysis','specialist'],['review','independent_reviewer'],['review','reviewer'],['lead','synthesizer'],['audit','final_auditor']].map(([agentId, assignment]) => ({ stage: 'crew_assignment_completed', agentId, assignment })),
  finalAudit: [{ accepted: true }], coverage: [{ status: 'covered' }], reviews: [{ issues: [], targetedIssues: [] }],
});
test('whole workflow validation refuses partial, unaudited, uncovered and recovered runs', () => {
  assert.equal(validateWholeWorkflow(good()).passed, true);
  for (const mutate of [
    r => r.events.splice(2, 1),
    r => { r.finalAudit = []; },
    r => { r.finalAudit[0].accepted = false; },
    r => { r.coverage[0].status = 'incomplete'; },
    r => r.events.push({ stage: 'model_failed' }),
    r => { r.status = 'limited'; },
    r => r.reviews[0].issues.push('A requested recommendation was omitted.'),
    r => r.reviews[0].targetedIssues.push({ taskIds: ['task1'], reason: 'Missing analysis' }),
  ]) {
    const result = good(); mutate(result);
    assert.equal(validateWholeWorkflow(result).passed, false);
  }
});
