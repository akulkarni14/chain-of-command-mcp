import { z } from 'zod';
import { GroqModel } from '../src/model.js';
import { runTask } from '../src/engine.js';
import { planSchema } from '../src/schemas.js';

const model = new GroqModel();
const source = { id: 'brief', text: 'The pilot has 20 users. It lasts 4 weeks.' };

const probe = await model.complete({
  stage: 'planner',
  context: { prompt: 'Verify two facts from the source.', sources: [source], maxAgents: 2 },
  schema: JSON.stringify(z.toJSONSchema(planSchema)),
  maxOutputTokens: 700,
  signal: AbortSignal.timeout(60000),
});

console.log(JSON.stringify({ connectivity: 'ok', model: model.model, plannerTasks: probe.value.tasks.length, usageReceived: Boolean(probe.usage) }));

const result = await runTask({
  prompt: 'State how many users are in the pilot and how long it lasts.',
  sources: [source],
  limits: {
    maxAgents: 2, maxCalls: 14, maxOutputTokens: 1000, maxTotalOutputTokens: 14000,
    timeoutMs: 240000, maxRepairRounds: 0, maxToolCalls: 2, maxToolRounds: 1,
    maxModelRetries: 1, maxMessageRounds: 0,
  },
}, model);

console.log(JSON.stringify({
  endToEndStatus: result.status,
  calls: result.usage.calls,
  finalAuditCount: result.finalAudit.length,
  hasAnswer: Boolean(result.answer),
  limitations: result.limitations.length,
}));

if (result.status !== 'completed' || !result.answer || !result.finalAudit.length) process.exitCode = 1;
