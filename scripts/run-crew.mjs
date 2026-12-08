import { parseArgs } from 'node:util';
import { readFileSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { runIntegratedTask } from '../src/workflow.js';
import { ChatModel, GroqModel } from '../src/model.js';
import { DemoModel, demoInput } from '../src/demo-model.js';
import { ResearchTools } from '../src/tools.js';

const { values } = parseArgs({ options: {
  input: { type: 'string' }, out: { type: 'string', default: 'results/crew-result.json' },
  provider: { type: 'string', default: 'ollama' }, model: { type: 'string' },
  demo: { type: 'boolean', default: false },
  'timeout-ms': { type: 'string' },
  'ollama-format': { type: 'string', default: 'schema' },
  'context-size': { type: 'string', default: '8192' },
} });
if (!values.demo && !values.input) throw new Error('Supply --input path/to/task.json, or --demo for a scripted provider test.');
if (!['ollama', 'groq'].includes(values.provider)) throw new Error('Provider must be ollama or groq');
const input = values.demo ? demoInput : JSON.parse(readFileSync(values.input, 'utf8'));
if (values['timeout-ms']) input.limits = { ...input.limits, timeoutMs: Number(values['timeout-ms']) };
const model = values.demo ? new DemoModel() : values.provider === 'groq'
  ? new GroqModel({ ...(values.model ? { model: values.model } : {}) })
  : new ChatModel({ baseUrl: 'http://localhost:11434/v1', model: values.model || 'mistral:latest',
    provider: 'ollama', timeoutMs: 300000, structuredOutput: true, strictStructuredOutput: true,
    ollamaFormat: values['ollama-format'],
    requestOptions: { temperature: 0, num_ctx: Number(values['context-size']) } });
const controller = new AbortController();
const runId = randomUUID();
const configuration = { provider: values.demo ? 'scripted' : values.provider, model: model.model, ollamaFormat: model.ollamaFormat, requestOptions: model.requestOptions };
const tracePath = values.out + '.trace.jsonl';
mkdirSync(dirname(values.out), { recursive: true });
writeFileSync(tracePath, JSON.stringify({ type: 'run_started', runId, configuration, scriptedModel: values.demo, input }) + '\n');
const originalComplete = model.complete.bind(model);
let call = 0;
model.complete = async request => {
  const callId = ++call;
  appendFileSync(tracePath, JSON.stringify({ type: 'request', runId, callId, stage: request.stage, context: request.context }) + '\n');
  try {
    const response = await originalComplete(request);
    appendFileSync(tracePath, JSON.stringify({ type: 'response', runId, callId, stage: request.stage, ...response }) + '\n');
    return response;
  } catch (error) {
    appendFileSync(tracePath, JSON.stringify({ type: 'request_failed', runId, callId, stage: request.stage, error: error.safeMessage || 'Model request failed' }) + '\n');
    throw error;
  }
};
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());
const result = await runIntegratedTask(input, model, event => {
  appendFileSync(tracePath, JSON.stringify({ type: 'event', runId, ...event }) + '\n');
  console.error(JSON.stringify({ stage: event.stage, agentId: event.agentId, taskId: event.taskId, elapsedMs: event.elapsedMs }));
}, controller.signal, { crewai: true, tools: new ResearchTools({ allowedHosts: (process.env.RESEARCH_ALLOWED_HOSTS || '').split(',') }) });
mkdirSync(dirname(values.out), { recursive: true });
writeFileSync(values.out, JSON.stringify({ ...result, runId, configuration, model: model.model, scriptedModel: values.demo }, null, 2));
console.log(result.answer);
console.log(`Result and complete trace: ${values.out}`);
console.log(JSON.stringify(result.workflowValidation));
if (!result.workflowValidation?.passed) process.exitCode = 1;
