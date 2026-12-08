import { mkdirSync, writeFileSync } from 'node:fs';

// Preserve fetched text verbatim; no model-written summaries masquerading as sources.
const documents = [
  ['langgraph', 'https://raw.githubusercontent.com/langchain-ai/langgraph/main/README.md'],
  ['crewai', 'https://raw.githubusercontent.com/crewAIInc/crewAI/main/README.md'],
  ['autogen', 'https://raw.githubusercontent.com/microsoft/autogen/main/README.md'],
  ['openai_agents', 'https://raw.githubusercontent.com/openai/openai-agents-python/main/README.md'],
];
mkdirSync('results/framework-docs', { recursive: true });
const sources = [];
for (const [id, url] of documents) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`${id}: HTTP ${response.status}`);
  const text = await response.text();
  writeFileSync(`results/framework-docs/${id}.md`, text);
  sources.push({ id, url, text: text.slice(0, 30000) });
}
writeFileSync('results/framework-sources.json', JSON.stringify(sources, null, 2));
console.log(sources.map(s => ({ id: s.id, characters: s.text.length })));
