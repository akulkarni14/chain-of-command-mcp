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
    // Local Ollama inference is slower than hosted providers. The input schema's
    // two-minute default is too short for a full five-agent run, especially when
    // specialist calls queue behind one another. Keep the workflow bounded, but
    // give Ollama a one-hour task budget unless the caller requests a longer
    // supported limit.
    const configuredOllamaTimeout = Number(process.env.OLLAMA_WORKFLOW_TIMEOUT_MS || 3600000);
    const ollamaWorkflowTimeout = Number.isFinite(configuredOllamaTimeout)
      ? Math.min(3600000, Math.max(100, configuredOllamaTimeout))
      : 3600000;
    const workflowLimits = {
      ...input.limits,
      ...(provider.provider === 'ollama' ? {
        timeoutMs: Math.max(input.limits?.timeoutMs ?? 0, Math.min(3600000, ollamaWorkflowTimeout)),
        maxRepairRounds: 0,
        maxMessageRounds: 0,
      } : {}),
      maxAgents: Math.min(input.limits?.maxAgents ?? 2, 2),
    };
    const result = await runTask({ ...input, execution: 'sequential', limits: {
      ...workflowLimits,
    } }, model, record, signal, options);
    result.framework = 'crewai';
    result.agents = crewRoles;
    result.events = events;
    result.workflowValidation = validateWholeWorkflow(result);
    return result;
  } finally { model.close(); }
}
