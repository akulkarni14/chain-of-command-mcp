import { GroqModel } from '../src/model.js';
import { runTask } from '../src/engine.js';
const model = new GroqModel();
for (const execution of ['extractive', 'sequential']) {
  const result = await runTask({
    prompt: 'State the number of pilot users and its duration from the supplied source.',
    sources: [{ id: 'brief', text: 'The pilot has 20 users. The pilot lasts 4 weeks.' }], execution,
    limits: { maxAgents: 2, maxCalls: 12, maxOutputTokens: 1500, maxRepairRounds: 0, maxMessageRounds: 0, maxToolCalls: 0, timeoutMs: 180000 },
  }, model);
  console.log(JSON.stringify({ execution, status: result.status, calls: result.usage.calls, acceptedStatements: result.finalAudit.filter(s => s.accepted).length, limitations: result.limitations }));
  if (result.status !== 'completed' || !result.finalAudit.some(s => s.accepted) || result.usage.calls > 12) process.exitCode = 1;
}
