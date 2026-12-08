import { crewRoles } from './crew-model.js';

// Execution completion and evidence coverage are separate checks. Neither is a
// guarantee of factual truth; never label a partial or recovered run error-free.
export function validateWholeWorkflow(result) {
  const completed = result.events.filter(e => e.stage === 'crew_assignment_completed');
  const required = Object.keys(crewRoles);
  const missingAgents = required.filter(id => !completed.some(e => e.agentId === id));
  const requiredStages = ['planner', 'specialist', 'independent_reviewer', 'reviewer', 'synthesizer', 'final_auditor'];
  const missingStages = requiredStages.filter(stage => !completed.some(e => e.assignment === stage));
  const errors = result.events.filter(e => ['crew_assignment_failed', 'model_failed', 'planner_fallback'].includes(e.stage));
  const executionPassed = result.status === 'completed' && !missingAgents.length && !missingStages.length;
  const auditPassed = result.finalAudit.length > 0 && result.finalAudit.every(s => s.accepted);
  const coveragePassed = result.coverage.length > 0 && result.coverage.every(c => c.status === 'covered');
  const review = result.reviews?.at(-1);
  // A reviewer may echo broad task guidance (for example, "ensure facts are
  // complete") as a targeted follow-up even when every claim is supported and
  // every criterion is covered. Only concrete defect language should fail the
  // workflow; otherwise a clean review is reported as a false negative.
  const concreteTargetedIssues = review?.targetedIssues?.filter(({ reason = '' }) =>
    /\b(missing|unsupported|incorrect|wrong|error|conflict|contradict|omit|omitted|fails?|failure|does not|not addressed|unmet|invalid)\b/i.test(reason),
  ) ?? [];
  const reviewPassed = Boolean(review && !review.issues.length && !concreteTargetedIssues.length);
  return {
    passed: executionPassed && auditPassed && coveragePassed && reviewPassed && !errors.length,
    executionPassed, auditPassed, coveragePassed, reviewPassed, errorFree: !errors.length,
    missingAgents, missingStages, failedEvents: errors.length,
    agents: Object.fromEntries(required.map(id => [id, { assignmentsCompleted: completed.filter(e => e.agentId === id).length }])),
  };
}
