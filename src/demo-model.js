// Deterministic fixture, deliberately wrong on the first pass. Not an AI model.
export class DemoModel {
  constructor() { this.attempts = new Map(); }
  async complete({ stage, context }) {
    let value;
    if (stage === 'planner') value = {
      criteria: ['Report the pilot size and duration accurately'],
      tasks: [
        { id: 'size', role: 'Pilot analyst', instruction: 'Find the pilot size', dependsOn: [] },
        { id: 'duration', role: 'Schedule analyst', instruction: 'Find the pilot duration', dependsOn: [] },
      ],
    };
    else if (stage === 'specialist') {
      const id = context.task.id, attempt = (this.attempts.get(id) ?? 0) + 1;
      this.attempts.set(id, attempt);
      const text = id === 'size' ? (attempt === 1 ? 'The pilot has 25 users.' : 'The pilot has 20 users.') : 'The pilot lasts 4 weeks.';
      value = { summary: text, claims: [{ id: 'fact', text, evidence: [{ sourceId: 'brief', quote: id === 'size' ? 'The pilot has 20 users.' : 'The pilot lasts 4 weeks.' }], assumptions: [], dependsOn: [] }], messages: [] };
    } else if (stage === 'reviewer') value = {
      criterionChecks: context.criteria.map((_, index) => ({ index, addressed: true, claimIds: context.claims.map(c => c.id), reason: 'Pilot size and duration are present; individual verdicts check accuracy.' })),
      verdicts: context.claims.map(c => ({ claimId: c.id, supported: !c.text.includes('25'), reason: c.text.includes('25') ? 'The source says 20, not 25.' : 'The supplied quote directly supports the claim.' })), issues: [],
    };
    else if (stage === 'adaptive_planner') value = { tasks: [], reason: 'Existing specialists can repair the issue.' };
    else if (stage === 'synthesizer') value = { statements: context.claims.filter(c => ['supported', 'unchecked'].includes(c.status)).map(c => ({ text: c.text, claimIds: [c.id] })), limitations: [] };
    else if (stage === 'final_auditor') value = { verdicts: context.statements.map((s, index) => ({ index, supported: true, reason: 'Statement restates its cited claim.' })) };
    else value = { answer: 'The pilot has 20 users and lasts 4 weeks.', limitations: [] };
    return { value, usage: { total_tokens: 100 } };
  }
}
export const demoInput = {
  prompt: 'How many users are in the pilot, and how long does it last?',
  sources: [{ id: 'brief', text: 'The pilot has 20 users. The pilot lasts 4 weeks.' }],
};
