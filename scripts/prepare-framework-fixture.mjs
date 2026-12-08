import { readFileSync, writeFileSync } from 'node:fs';
const ranges = { langgraph: [[35, 45]], crewai: [[165, 188], [390, 402]], autogen: [[14, 25], [177, 202]], openai_agents: [[3, 23]] };
const sources = JSON.parse(readFileSync('results/framework-sources.json', 'utf8'));
for (const source of sources) {
  const lines = readFileSync(`results/framework-docs/${source.id}.md`, 'utf8').split('\n');
  source.text = ranges[source.id].map(([start, end]) => lines.slice(start - 1, end).join('\n')).join('\n\n')
    .replace(/<[^>]*>/g, '').replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\*\*/g, '').replace(/\n{3,}/g, '\n\n');
}
writeFileSync('results/framework-sources.json', JSON.stringify(sources, null, 2));
