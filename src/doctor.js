import { ChatModel } from './model.js';
import { answerSchema } from './schemas.js';
import { z } from 'zod';

const live = process.argv.includes('--live');
const configured = Boolean(process.env.MODEL_BASE_URL && process.env.MODEL_NAME);
const report = {
  node: process.version, modelConfigured: configured,
  apiKeyPresent: Boolean(process.env.MODEL_API_KEY),
  retrievalEnabled: Boolean(process.env.RESEARCH_ALLOWED_HOSTS?.trim() || process.env.EXA_API_KEY?.trim()),
  exaSearchEnabled: Boolean(process.env.EXA_API_KEY?.trim()),
  liveProbeRequested: live,
};
try {
  if (!configured) {
    report.modelMode = 'client-sampling';
    report.nextStep = 'No server model is configured. MCP will request sampling from the connected client, which must advertise MCP sampling support.';
    if (live) report.liveProbe = 'skipped_client_sampling_requires_connected_mcp_client';
  } else {
    report.modelMode = 'server-provider';
    const model = new ChatModel({ baseUrl: process.env.MODEL_BASE_URL, model: process.env.MODEL_NAME, apiKey: process.env.MODEL_API_KEY });
    report.endpointValid = true;
    if (live) {
      const response = await model.complete({ stage: 'baseline', context: { prompt: 'From the supplied source, how many users are in the pilot?', sources: [{ id: 'brief', text: 'The pilot has 20 users.' }] }, schema: JSON.stringify(z.toJSONSchema(answerSchema)), maxOutputTokens: 256, signal: AbortSignal.timeout(30000) });
      const answer = answerSchema.parse(response.value);
      report.liveProbe = 'passed'; report.answer = answer.answer; report.usage = response.usage;
      report.note = 'Connection and response format passed. This is not a quality evaluation.';
    } else report.nextStep = 'Configuration is valid. Use npm run doctor -- --live for an explicit model connection test.';
  }
} catch (error) { report.error = error.message; process.exitCode = 1; }
console.log(JSON.stringify(report, null, 2));
