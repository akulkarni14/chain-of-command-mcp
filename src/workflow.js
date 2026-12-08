import { runTask } from './engine.js';
import { CrewModel, crewRoles } from './crew-model.js';
import { validateWholeWorkflow } from './workflow-validation.js';

export async function runIntegratedTask(input, provider, onProgress = () => {}, signal, options = {}) {
  // Scripted demos need no Python; integration tests can explicitly enable it.
  const enabled = options.crewai ?? Boolean(provider?.provider);
  if (!enabled || input.mode === 'baseline' || input.execution === 'extractive')
    return runTask(input, provider, onProgress, signal, options);
  const started = Date.now(), events = [];
  const record = event => {
    const item = { ...event, elapsedMs: Date.now() - started };
    events.push(item); onProgress(item);
  };
  const model = new CrewModel(provider, record);
  try {
    const result = await runTask({ ...input, execution: 'sequential', limits: {
      ...(provider.provider === 'ollama' ? { timeoutMs: 900000, maxRepairRounds: 0, maxMessageRounds: 0 } : {}),
      ...input.limits, maxAgents: Math.min(input.limits?.maxAgents ?? 2, 2),
    } }, model, record, signal, options);
    result.framework = 'crewai';
    result.agents = crewRoles;
    result.events = events;
    result.workflowValidation = validateWholeWorkflow(result);
    return result;
  } finally { model.close(); }
}
