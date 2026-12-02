import { parseArgs } from 'node:util';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { evaluate, scoreFiles } from './evaluation.js';
import { DemoModel, demoInput } from './demo-model.js';
import { ChatModel } from './model.js';
import { ResearchTools } from './tools.js';

const readJson = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));

try {
  const { values } = parseArgs({ options: {
    demo: { type: 'boolean', default: false }, cases: { type: 'string' }, out: { type: 'string' },
    limits: { type: 'string' }, score: { type: 'string' }, grades: { type: 'string' },
  } });
  if (values.score) {
    if (!values.grades) throw new Error('Provide --grades with the completed grading file');
    const summary = scoreFiles(values.score, values.grades);
    writeFileSync(resolve(values.score, 'scored-metrics.json'), JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary, null, 2));
  } else {
    if (!values.demo && !values.cases) throw new Error('Provide --cases dataset.json or --demo');
    const cases = values.demo ? [{ id: 'pilot-demo', ...demoInput, reference: '20 users; 4 weeks.', rubric: ['Correct user count', 'Correct duration'] }] : readJson(values.cases);
    const limits = values.limits ? readJson(values.limits) : {};
    const outputDirectory = resolve(values.out || `results/${values.demo ? 'demo' : 'live'}-${Date.now()}`);
    mkdirSync(dirname(outputDirectory), { recursive: true });
    const modelFactory = values.demo ? () => new DemoModel() : variant => {
      const separateBaseline = variant === 'baseline' && Boolean(process.env.BASELINE_MODEL_NAME);
      return new ChatModel({
        baseUrl: separateBaseline ? process.env.BASELINE_MODEL_BASE_URL || process.env.MODEL_BASE_URL : process.env.MODEL_BASE_URL,
        model: separateBaseline ? process.env.BASELINE_MODEL_NAME : process.env.MODEL_NAME,
        apiKey: separateBaseline ? process.env.BASELINE_MODEL_API_KEY ?? process.env.MODEL_API_KEY : process.env.MODEL_API_KEY,
      });
    };
    const manifest = await evaluate({ cases, limits, outputDirectory, demo: values.demo,
      modelName: values.demo ? 'scripted-fixture' : process.env.MODEL_NAME,
      baselineModelName: values.demo ? 'scripted-fixture' : process.env.BASELINE_MODEL_NAME || process.env.MODEL_NAME,
      modelFactory, toolsFactory: () => new ResearchTools({ allowedHosts: (process.env.RESEARCH_ALLOWED_HOSTS ?? '').split(',') }),
    });
    console.log(`Saved ${manifest.runs.length} runs to ${outputDirectory}. Give graders blind.json and grades-template.json only.`);
    if (manifest.runs.some(r => r.result.status === 'failed')) process.exitCode = 1;
  }
} catch (error) { console.error(error.message); process.exitCode = 1; }
