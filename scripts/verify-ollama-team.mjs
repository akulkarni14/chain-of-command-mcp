import { mkdirSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs';
import { ChatModel } from '../src/model.js';
import { runTask } from '../src/engine.js';

const prompt = 'Compare LangGraph, CrewAI, AutoGen and OpenAI Agents SDK for production multi-agent applications. Evaluate architecture, orchestration, memory, tool integration, scalability, latency, cost and production readiness. Recommend the best framework for a small startup with evidence and trade-offs.';
const directory = `results/ollama-team-${Date.now()}`;
mkdirSync(directory, { recursive: true });
const sources = JSON.parse(readFileSync('results/framework-sources.json', 'utf8'));
const model = new ChatModel({ baseUrl: 'http://localhost:11434/v1', model: process.env.OLLAMA_MODEL || 'mistral:latest', provider: 'ollama', timeoutMs: 300000, structuredOutput: true, strictStructuredOutput: true, requestOptions: { temperature: 0 } });
const complete = model.complete.bind(model);
let attempt = 0;
model.complete = async request => {
  const number = ++attempt;
  writeFileSync(`${directory}/${number}-${request.stage}-request.json`, JSON.stringify({ stage: request.stage, context: request.context, schema: JSON.parse(request.schema) }, null, 2));
  const response = await complete(request);
  writeFileSync(`${directory}/${number}-${request.stage}-response.json`, JSON.stringify(response, null, 2));
  return response;
};
const input = { prompt, sources, execution: 'auto', limits: { maxAgents: 2, maxCalls: 12, maxOutputTokens: 2200, maxTotalOutputTokens: 30000, timeoutMs: 1800000, maxRepairRounds: 1, maxMessageRounds: 0, maxToolCalls: 0 } };
writeFileSync(`${directory}/input.json`, JSON.stringify(input, null, 2));
console.log(directory);
const controller = new AbortController();
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());
const result = await runTask(input, model, event => {
  appendFileSync(`${directory}/events.jsonl`, `${JSON.stringify(event)}\n`);
  writeFileSync(`${directory}/progress.json`, JSON.stringify(event, null, 2));
  console.log(JSON.stringify(event.stage === 'model_failed' ? event : { stage: event.stage, agent: event.agent, taskId: event.taskId, elapsedMs: event.elapsedMs }));
}, controller.signal);
writeFileSync(`${directory}/result.json`, JSON.stringify(result, null, 2));
writeFileSync(`${directory}/answer.txt`, result.answer);
const requiredStages = ['planner', 'specialist', 'independent_reviewer', 'reviewer', 'synthesizer', 'final_auditor'];
const checks = {
  completed: result.status === 'completed',
  multipleSpecialists: Object.keys(result.taskStates).length >= 2 && Object.values(result.taskStates).every(s => s === 'completed'),
  allStages: requiredStages.every(stage => result.events.some(e => e.stage === 'model_completed' && e.agent === stage)),
  noFallback: !result.events.some(e => e.stage === 'baseline' || e.stage === 'planner_fallback'),
  covered: result.coverage.length > 0 && result.coverage.every(c => c.status === 'covered'),
  audited: result.finalAudit.length > 0 && result.finalAudit.every(s => s.accepted),
  frameworks: ['LangGraph', 'CrewAI', 'AutoGen', 'OpenAI'].every(name => result.answer.includes(name)),
  dimensions: ['architecture', 'orchestration', 'memory', 'tool', 'scalab', 'latency', 'cost', 'production'].every(word => result.answer.toLowerCase().includes(word)),
  recommendation: /recommend/i.test(result.answer),
};
const summary = { model: model.model, checks, passed: Object.values(checks).every(Boolean), elapsedMs: result.elapsedMs, calls: result.usage.calls, limitations: result.limitations };
writeFileSync(`${directory}/summary.json`, JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary));
if (!summary.passed) process.exitCode = 1;
