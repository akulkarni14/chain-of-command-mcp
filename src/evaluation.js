import { randomUUID, randomInt } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { inputSchema, limitsSchema, sourceSchema } from './schemas.js';
import { runTask } from './engine.js';

export const casesSchema = z.array(z.object({
  id: z.string().min(1), prompt: z.string().min(1), sources: z.array(sourceSchema).default([]),
  reference: z.string().optional(), rubric: z.array(z.string()).default([]),
})).min(1).max(100).superRefine((cases, ctx) => {
  if (new Set(cases.map(c => c.id)).size !== cases.length) ctx.addIssue({ code: 'custom', message: 'Case IDs must be unique' });
});
const gradesSchema = z.array(z.object({
  answerId: z.string(), correctness: z.number().min(0).max(5), completeness: z.number().min(0).max(5),
  unsupportedAssertions: z.number().int().min(0), totalAssertions: z.number().int().min(0), notes: z.string().default(''),
}).refine(g => g.unsupportedAssertions <= g.totalAssertions, 'Unsupported assertions cannot exceed total assertions'));
const variants = ['team', 'baseline', 'no_review', 'no_repair'];
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });

export async function evaluate({ cases, modelFactory, toolsFactory, limits = {}, outputDirectory, demo = false, modelName = 'unspecified', baselineModelName = modelName }) {
  cases = casesSchema.parse(cases); limits = limitsSchema.parse(limits);
  // Refuse an existing output directory so prior evaluations cannot be overwritten.
  mkdirSync(outputDirectory, { recursive: false });
  const runs = [], blind = [];
  for (const entry of cases) {
    // Randomize execution order as well as display order to reduce timing/order effects.
    const order = [...variants];
    for (let i = order.length - 1; i > 0; i--) { const j = randomInt(i + 1); [order[i], order[j]] = [order[j], order[i]]; }
    for (const variant of order) {
      const task = inputSchema.parse({
        prompt: entry.prompt, sources: entry.sources, limits,
        mode: variant === 'baseline' ? 'baseline' : 'team',
        ablation: variant.startsWith('no_') ? variant : 'none',
        baselinePasses: variant === 'baseline' ? Math.min(30, limits.maxCalls) : 1,
      });
      // Reference answers and grading rubrics are deliberately excluded from task input.
      const result = await runTask(task, modelFactory(variant), () => {}, undefined, toolsFactory ? { tools: toolsFactory() } : {});
      const answerId = randomUUID();
      runs.push({ answerId, caseId: entry.id, variant, result });
      const rendered = result.answer.replace(/ \[[A-Za-z0-9_-]+:[A-Za-z0-9_:, -]+\]/g, '');
      blind.push({ answerId, caseId: entry.id, answer: rendered });
      // Checkpoint each completed run. Metadata remains outside the grading packet.
      writeJson(join(outputDirectory, `${answerId}.private.json`), runs.at(-1));
    }
  }
  for (let i = blind.length - 1; i > 0; i--) { const j = randomInt(i + 1); [blind[i], blind[j]] = [blind[j], blind[i]]; }
  const manifest = { version: 1, demo, modelName, baselineModelName, createdAt: new Date().toISOString(), budgetPolicy: 'Identical call/output-token/tool/time ceilings; actual usage may differ. Baseline self-refines within those ceilings.', limits, runs };
  writeJson(join(outputDirectory, 'private-manifest.json'), manifest);
  writeJson(join(outputDirectory, 'blind.json'), { cases, answers: blind });
  writeJson(join(outputDirectory, 'grades-template.json'), blind.map(a => ({ answerId: a.answerId, correctness: null, completeness: null, unsupportedAssertions: null, totalAssertions: null, notes: '' })));
  writeJson(join(outputDirectory, 'metrics.json'), summarize(manifest));
  return manifest;
}

export function summarize(manifest, rawGrades = []) {
  const grades = gradesSchema.parse(rawGrades);
  const known = new Set(manifest.runs.map(r => r.answerId)), seen = new Set();
  for (const grade of grades) {
    if (!known.has(grade.answerId) || seen.has(grade.answerId)) throw new Error('Unknown or duplicate answer ID in grades');
    seen.add(grade.answerId);
  }
  const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  const byAnswer = new Map(grades.map(g => [g.answerId, g]));
  const paired = [];
  for (const caseId of new Set(manifest.runs.map(r => r.caseId))) {
    const team = manifest.runs.find(r => r.caseId === caseId && r.variant === 'team');
    const baseline = manifest.runs.find(r => r.caseId === caseId && r.variant === 'baseline');
    const teamGrade = byAnswer.get(team?.answerId), baselineGrade = byAnswer.get(baseline?.answerId);
    if (!teamGrade || !baselineGrade) continue;
    paired.push({ caseId, correctnessDelta: teamGrade.correctness - baselineGrade.correctness,
      completenessDelta: teamGrade.completeness - baselineGrade.completeness,
      latencyDeltaMs: team.result.elapsedMs - baseline.result.elapsedMs,
      callsDelta: team.result.usage.calls - baseline.result.usage.calls });
  }
  return {
    demo: manifest.demo, modelName: manifest.modelName, baselineModelName: manifest.baselineModelName, budgetPolicy: manifest.budgetPolicy,
    note: 'Quality scores come only from submitted blind grades. Demo results are scripted and are not evidence of model performance.',
    pairedTeamVsBaseline: {
      note: 'Team minus baseline on cases graded for both variants. Descriptive comparison only; no statistical significance claim.',
      cases: paired.length, correctnessWins: paired.filter(p => p.correctnessDelta > 0).length,
      correctnessTies: paired.filter(p => p.correctnessDelta === 0).length, correctnessLosses: paired.filter(p => p.correctnessDelta < 0).length,
      meanCorrectnessDelta: mean(paired.map(p => p.correctnessDelta)), meanCompletenessDelta: mean(paired.map(p => p.completenessDelta)),
      meanLatencyDeltaMs: mean(paired.map(p => p.latencyDeltaMs)), meanCallsDelta: mean(paired.map(p => p.callsDelta)), perCase: paired,
    },
    variants: variants.map(variant => {
      const runs = manifest.runs.filter(r => r.variant === variant);
      const scored = runs.map(r => grades.find(g => g.answerId === r.answerId)).filter(Boolean);
      const assertions = scored.reduce((sum, g) => sum + g.totalAssertions, 0);
      return {
        variant, runs: runs.length, graded: scored.length,
        completed: runs.filter(r => r.result.status === 'completed').length,
        meanLatencyMs: mean(runs.map(r => r.result.elapsedMs)),
        meanCalls: mean(runs.map(r => r.result.usage.calls)),
        meanReservedOutputTokens: mean(runs.map(r => r.result.usage.reservedOutputTokens)),
        meanReportedTotalTokens: runs.every(r => r.result.usage.callsWithUsage === r.result.usage.calls) ? mean(runs.map(r => r.result.usage.reportedTotalTokens)) : null,
        correctness: mean(scored.map(g => g.correctness)), completeness: mean(scored.map(g => g.completeness)),
        unsupportedAssertionRate: assertions ? scored.reduce((sum, g) => sum + g.unsupportedAssertions, 0) / assertions : null,
      };
    }),
  };
}

export function scoreFiles(directory, gradesPath) {
  const manifest = JSON.parse(readFileSync(join(directory, 'private-manifest.json'), 'utf8'));
  const grades = JSON.parse(readFileSync(gradesPath, 'utf8').replace(/^\uFEFF/, ''));
  return summarize(manifest, grades);
}
