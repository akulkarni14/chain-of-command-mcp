import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { ChatModel } from '../src/model.js';
import { runTask } from '../src/engine.js';

// Local-only verification; never loads .env or falls back to a paid provider.
const baseUrl = 'http://localhost:11434';
const response = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(10000) });
assert.ok(response.ok, 'Ollama model discovery failed');
const { models } = await response.json();
const name = process.env.OLLAMA_MODEL || [...models].sort((a, b) => a.size - b.size)[0]?.name;
assert.ok(models.some(model => model.name === name), 'Start Ollama with a downloaded model first');
const timeoutMs = Number(process.env.OLLAMA_TIMEOUT_MS || 300000);
assert.ok(Number.isInteger(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= 300000, 'OLLAMA_TIMEOUT_MS must be between 1000 and 300000');
const model = new ChatModel({
  baseUrl: `${baseUrl}/v1`, model: name, provider: 'ollama', timeoutMs,
  structuredOutput: true, strictStructuredOutput: true, requestOptions: { temperature: 0 },
});
const directory = `results/ollama-${Date.now()}`;
mkdirSync(directory, { recursive: true });
console.log(`Testing downloaded model ${name}; results: ${directory}`);
const cases = [
  { id: 'pilot', prompt: 'State the number of pilot users and its duration from the supplied source.', text: 'The pilot has 20 users. The pilot lasts 4 weeks.', expected: [/\b(?:20\s+users|users\s+(?:is|are)\s+20)\b/i, /\b4\s+weeks\b/i] },
  { id: 'transfer', prompt: 'State the number of trial participants and its duration from the supplied source.', text: 'The trial has 37 participants. The trial lasts 6 days.', expected: [/\b(?:37\s+participants|participants\s+(?:is|are)\s+37)\b/i, /\b6\s+days\b/i] },
];
const summaries = [];
const executions = process.env.OLLAMA_EXECUTION ? [process.env.OLLAMA_EXECUTION] : ['extractive', 'sequential'];
assert.ok(executions.every(value => ['extractive', 'sequential'].includes(value)), 'OLLAMA_EXECUTION must be extractive or sequential');
for (const execution of executions) {
  for (const testCase of cases) {
    const result = await runTask({
      prompt: testCase.prompt, sources: [{ id: 'brief', text: testCase.text }], execution,
      limits: { maxAgents: 1, maxCalls: 12, maxOutputTokens: 1500, maxRepairRounds: 1, maxMessageRounds: 0, maxToolCalls: 0, timeoutMs: 600000 },
    }, model);
    writeFileSync(`${directory}/${execution}-${testCase.id}.json`, JSON.stringify(result, null, 2));
    const passed = result.status === 'completed' && testCase.expected.every(pattern => pattern.test(result.answer)) && result.finalAudit.some(item => item.accepted) && result.usage.calls <= 12 && (execution === 'extractive' || result.coverage.every(item => item.status === 'covered'));
    const summary = { model: name, execution, case: testCase.id, passed, status: result.status, answer: result.answer, calls: result.usage.calls, limitations: result.limitations };
    summaries.push(summary);
    writeFileSync(`${directory}/summary.json`, JSON.stringify(summaries, null, 2));
    console.log(JSON.stringify(summary));
    if (!passed) process.exitCode = 1;
  }
}
