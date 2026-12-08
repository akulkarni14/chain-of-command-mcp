import { z } from 'zod';

export const idSchema = z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/);
const id = idSchema;
export const sourceSchema = z.object({ id, text: z.string().min(1).max(30000), url: z.string().url().optional() });
export const limitsSchema = z.object({
  maxAgents: z.number().int().min(1).max(12).default(4),
  maxCalls: z.number().int().min(1).max(200).default(12),
  maxOutputTokens: z.number().int().min(64).max(8192).default(1500),
  maxTotalOutputTokens: z.number().int().min(64).max(200000).default(30000),
  timeoutMs: z.number().int().min(100).max(3600000).default(120000),
  maxRepairRounds: z.number().int().min(0).max(5).default(1),
  maxToolCalls: z.number().int().min(0).max(50).default(8),
  maxToolRounds: z.number().int().min(0).max(5).default(2),
  maxModelRetries: z.number().int().min(0).max(3).default(1),
  maxMessageRounds: z.number().int().min(0).max(5).default(2),
}).strict();
export const inputSchema = z.object({
  prompt: z.string().trim().min(1).max(30000),
  sources: z.array(sourceSchema).max(30).default([]),
  limits: limitsSchema.default(() => limitsSchema.parse({})),
  mode: z.enum(['team', 'baseline']).default('team'),
  execution: z.enum(['auto', 'sequential', 'extractive']).default('auto'),
  ablation: z.enum(['none', 'no_review', 'no_repair']).default('none'),
  baselinePasses: z.number().int().min(1).max(30).default(1),
}).strict().superRefine((value, ctx) => {
  if (new Set(value.sources.map(s => s.id)).size !== value.sources.length)
    ctx.addIssue({ code: 'custom', message: 'Source IDs must be unique' });
});
export const taskSchema = z.object({ id, role: z.string().min(1).max(500), instruction: z.string().min(1).max(8000), dependsOn: z.array(id).max(12).default([]) });
export const planSchema = z.object({ criteria: z.array(z.string().min(1)).min(1).max(20), tasks: z.array(taskSchema).min(1).max(12) });
export const findingSchema = z.object({
  summary: z.string().max(12000),
  claims: z.array(z.object({
    id, text: z.string().min(1).max(8000),
    kind: z.enum(['fact', 'assessment']).default('fact'),
    evidence: z.array(z.object({ sourceId: id, quote: z.string().min(1).max(10000) })).max(20).default([]),
    assumptions: z.array(z.string()).max(20).default([]),
    dependsOn: z.array(z.string()).max(30).default([]),
  })).max(30),
  messages: z.array(z.object({ to: id, text: z.string().min(1).max(4000) })).max(12).default([]),
}).superRefine((value, ctx) => {
  if (new Set(value.claims.map(claim => claim.id)).size !== value.claims.length)
    ctx.addIssue({ code: 'custom', path: ['claims'], message: 'Claim IDs must be unique within a finding' });
});
export const reviewSchema = z.object({
  verdicts: z.array(z.object({ claimId: z.string(), supported: z.boolean(), reason: z.string().min(1) })).max(360),
  issues: z.array(z.string()).max(30).default([]),
  targetedIssues: z.array(z.object({ taskIds: z.array(id).min(1).max(12), reason: z.string().min(1) })).max(30).default([]),
  criterionChecks: z.array(z.object({ index: z.number().int().min(0), addressed: z.boolean(), claimIds: z.array(z.string()).max(360), taskIds: z.array(id).max(12).default([]), reason: z.string().min(1) })).max(20).default([]),
});
export const answerSchema = z.object({ answer: z.string().min(1).max(30000), limitations: z.array(z.string()).max(30).default([]) });
export const synthesisSchema = z.object({
  statements: z.array(z.object({ text: z.string().min(1).max(8000), claimIds: z.array(z.string()).min(1).max(30) })).max(60),
  limitations: z.array(z.string()).max(30).default([]),
});
export const auditSchema = z.object({
  verdicts: z.array(z.object({ index: z.number().int().min(0), supported: z.boolean(), reason: z.string().min(1) })).max(60),
});
export const adaptationSchema = z.object({ tasks: z.array(taskSchema).max(12), reason: z.string().min(1) });
export const toolRequestSchema = z.object({ toolRequests: z.array(z.discriminatedUnion('name', [
  z.object({ name: z.literal('calculate'), expression: z.string().min(1).max(256) }).strict(),
  z.object({ name: z.literal('fetch_url'), url: z.string().url().max(2000) }).strict(),
])).min(1).max(4) }).strict();
