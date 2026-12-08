import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { ChatModel } from '../src/model.js';
import { runIntegratedTask as runTask } from '../src/workflow.js';

const prompt = `Investigate the following question:
What are the advantages and disadvantages of BM25, dense vector retrieval and hybrid retrieval for an AI-powered job recommendation platform?

Requirements:
- Independently investigate the three retrieval approaches.
- Compare accuracy, latency, computational requirements and implementation complexity.
- Identify situations where each approach performs best.
- Critically evaluate the findings.
- Produce a concise final recommendation.

Return a structured final report.`;

const directory = `results/ollama-user-task-${Date.now()}`;
mkdirSync(directory, { recursive: true });
const model = new ChatModel({
  baseUrl: 'http://localhost:11434/v1',
  model: process.env.OLLAMA_MODEL || 'mistral:latest',
  provider: 'ollama',
  timeoutMs: 120000,
  structuredOutput: true,
  strictStructuredOutput: true,
  requestOptions: { temperature: 0, num_ctx: 4096, keep_alive: '10m' },
});
const originalComplete = model.complete.bind(model);
let requestNumber = 0;
model.complete = async request => {
  const n = ++requestNumber;
  writeFileSync(`${directory}/${n}-${request.stage}-request.json`, JSON.stringify({ stage: request.stage, context: request.context }, null, 2));
  const response = await originalComplete(request);
  writeFileSync(`${directory}/${n}-${request.stage}-response.json`, JSON.stringify(response, null, 2));
  return response;
};

const input = {
  prompt,
  mode: process.env.OLLAMA_MODE || 'team',
  execution: 'auto',
  limits: {
    maxAgents: 2,
    maxCalls: 12,
    maxOutputTokens: 900,
    maxTotalOutputTokens: 10800,
    timeoutMs: 180000,
    maxRepairRounds: 0,
    maxMessageRounds: 0,
    maxToolCalls: 2,
    maxToolRounds: 1,
  },
};
writeFileSync(`${directory}/input.json`, JSON.stringify(input, null, 2));
const controller = new AbortController();
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());
const result = await runTask(input, model, event => {
  appendFileSync(`${directory}/events.jsonl`, `${JSON.stringify(event)}\n`);
  console.error(JSON.stringify({ stage: event.stage, agent: event.agent, taskId: event.taskId, elapsedMs: event.elapsedMs, error: event.error }));
}, controller.signal);
writeFileSync(`${directory}/result.json`, JSON.stringify(result, null, 2));
writeFileSync(`${directory}/answer.txt`, result.answer || '');
console.log(JSON.stringify({ directory, model: model.model, result }, null, 2));
