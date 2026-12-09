import { z } from 'zod';
import { inputSchema, planSchema, taskSchema, findingSchema, reviewSchema, answerSchema, adaptationSchema, synthesisSchema, auditSchema, toolRequestSchema } from './schemas.js';
import { EvidenceGraph, validatePlan } from './graph.js';
import { ResearchTools } from './tools.js';
import { ModelError } from './model.js';
import { setTimeout as delay } from 'node:timers/promises';
import { assessCoverage } from './coverage.js';
import { errorDetails } from './logging.js';

class BudgetError extends Error {}

export async function runTask(rawInput, model, onProgress = () => {}, externalSignal, { tools = new ResearchTools() } = {}) {
  const input = inputSchema.parse(rawInput);
  const { prompt, limits, mode, ablation } = input;
  limits.maxCalls = Math.min(12, limits.maxCalls);
  if (model.preferCompact) {
    if (rawInput.limits?.maxRepairRounds === undefined) limits.maxRepairRounds = 0;
    if (rawInput.limits?.maxMessageRounds === undefined) limits.maxMessageRounds = 0;
  }
  const sources = structuredClone(input.sources);
  const independentSources = structuredClone(input.sources);
  const started = Date.now();
  const signal = AbortSignal.any([AbortSignal.timeout(limits.timeoutMs), ...(externalSignal ? [externalSignal] : [])]);
  const graph = new EvidenceGraph(sources);
  const events = [], messages = [], findings = new Map(), reviews = [], toolHistory = [], finalAudit = [];
  const usage = { calls: 0, toolCalls: 0, reservedOutputTokens: 0, reportedTotalTokens: 0, callsWithUsage: 0 };
  let plan, answer = '', status = 'completed', coverage = [];
  const limitations = [];
  const taskStates = {};
  let protectedCalls = 0;
  const canAfford = calls => limits.maxCalls - usage.calls >= calls && limits.maxTotalOutputTokens - usage.reservedOutputTokens >= calls * limits.maxOutputTokens;
  function skipOptional(activity) {
    const reason = `${activity} stopped to preserve the budget for review and final audit.`;
    limitations.push(reason); emit('budget_preserved', { activity, reason });
  }
  function emit(stage, detail = {}) {
    const event = { stage, elapsedMs: Date.now() - started, ...structuredClone(detail) };
    events.push(event); onProgress(structuredClone(event));
  }
  async function bounded(operation) {
    signal.throwIfAborted();
    let abort;
    const aborted = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
    try { return await Promise.race([operation(), aborted]); }
    finally { signal.removeEventListener('abort', abort); }
  }
  async function bootstrapWebEvidence() {
    if (sources.length || !tools.exaApiKey || limits.maxToolCalls < 1 || limits.maxToolRounds < 1) return;
    const request = { name: 'exa_search', query: `${prompt} supporting evidence`.trim().slice(0, 500) };
    usage.toolCalls++;
    emit('web_search', { provider: 'exa', purpose: 'source_bootstrap' });
    try {
      const source = await bounded(() => tools.execute(request, signal));
      const discovered = Array.isArray(source.documents) && source.documents.length
        ? source.documents.map((document, index) => ({
          ...document,
          id: `${source.id}_${index + 1}`,
          kind: source.kind,
          query: source.query,
          retrievedAt: source.retrievedAt,
        }))
        : [source];
      for (const item of discovered) {
        if (graph.sources.has(item.id)) throw new Error('Duplicate tool source ID');
        sources.push(item); graph.sources.set(item.id, item);
        independentSources.push(structuredClone(item));
      }
      const record = { stage: 'research_bootstrap', request, source, sources: discovered };
      toolHistory.push(record); emit('tool_completed', record);
    } catch (error) {
      if (signal.aborted) throw error;
      const record = { stage: 'research_bootstrap', request, ...errorDetails(error), error: error.message };
      toolHistory.push(record); emit('tool_failed', record);
      limitations.push('Automatic web research failed; execution continued with the available sources.');
    }
  }
  async function call(stage, originalContext, schema, allowTools = true) {
    const toolResults = [];
    let retries = 0, formatRetries = 0, transientRetries = 0, outputCorrection;
    for (let toolRound = 0; ;) {
      signal.throwIfAborted();
      const remaining = limits.maxTotalOutputTokens - usage.reservedOutputTokens;
      const reserve = stage === 'final_auditor' ? 0 : stage === 'synthesizer' ? (ablation === 'no_review' ? 0 : 1) : protectedCalls;
      const availableTokens = remaining - reserve * limits.maxOutputTokens;
      if (usage.calls >= limits.maxCalls - reserve || availableTokens < 64) throw new BudgetError('Model call or output-token budget exhausted (including finalization reserve)');
      const allowance = Math.min(limits.maxOutputTokens, availableTokens);
      const charge = () => {
        signal.throwIfAborted();
        if (usage.calls >= limits.maxCalls - reserve || usage.reservedOutputTokens + allowance > limits.maxTotalOutputTokens - reserve * limits.maxOutputTokens) throw new BudgetError('Physical model request budget exhausted');
        usage.calls++; usage.reservedOutputTokens += allowance;
        emit('provider_attempt', { agent: stage, call: usage.calls });
      };
      const callId = usage.calls + 1, callStarted = Date.now(), taskId = originalContext.task?.id;
      emit(stage, { call: callId, taskId, attempt: retries + 1 });
      const canUseTools = allowTools && toolRound < limits.maxToolRounds && usage.toolCalls < limits.maxToolCalls;
      let response;
      try {
      if (!model.accountsRequests) charge();
      response = await bounded(() => model.complete({
        stage,
        context: structuredClone({ ...originalContext,
          sources: stage === 'planner' && model.provider === 'ollama' ? sources.map(({ id, url }) => ({ id, url })) : stage === 'independent_reviewer' ? [...independentSources, ...toolResults.filter(r => r.source).map(r => r.source)] : sources,
          ...(outputCorrection ? { outputCorrection } : {}),
          ...(canUseTools ? { availableTools: tools.catalog() } : {}), ...(toolResults.length ? { toolResults } : {}) }),
        schema: JSON.stringify(z.toJSONSchema(canUseTools ? z.union([schema, toolRequestSchema]) : schema)),
        maxOutputTokens: allowance, signal, beforeRequest: charge,
      }));
      if (Number.isFinite(response.usage?.total_tokens) && response.usage.total_tokens >= 0) {
        usage.reportedTotalTokens += response.usage.total_tokens; usage.callsWithUsage++;
      }
      const parsed = response.value?.toolRequests ? toolRequestSchema.parse(response.value) : schema.parse(response.value);
      response.value = parsed;
      emit('model_completed', { agent: stage, taskId, call: callId, durationMs: Date.now() - callStarted, usage: response.usage ?? null });
      } catch (error) {
        emit('model_failed', { agent: stage, taskId, call: callId, durationMs: Date.now() - callStarted, ...errorDetails(error), error: error instanceof z.ZodError ? 'Response did not match the required schema' : error.message });
        const format = error instanceof z.ZodError || (error instanceof ModelError && error.format);
        // One format correction is part of decoding a usable response, even when
        // optional provider retries are disabled. It still consumes normal budgets.
        const retryLimit = format ? Math.max(1, limits.maxModelRetries) : limits.maxModelRetries;
        if (signal.aborted || (format ? formatRetries : transientRetries) >= retryLimit || (!format && !(error instanceof ModelError && error.retryable))) throw error;
        if (format) formatRetries++; else transientRetries++;
        retries++;
        if (format) outputCorrection = { instruction: error.code === 'MODEL_OUTPUT_TRUNCATED' ? 'The previous response exhausted the token limit. Return a complete, substantially shorter JSON object. Use concise claims, short exact quotations and no repeated prose.' : 'Return a complete JSON object matching the required schema.', issues: error instanceof z.ZodError ? error.issues.map(i => ({ path: i.path, code: i.code, message: i.message })).slice(0, 20) : [] };
        emit('model_retry', { agent: stage, taskId, call: callId, retry: retries, reason: format ? 'invalid_output' : 'transient_provider_error' });
        if (!format) {
          const waitMs = Math.max(250 * 2 ** (retries - 1), error.retryAfterMs ?? 0);
          if (waitMs >= limits.timeoutMs - (Date.now() - started)) throw new BudgetError('Provider rate limit cannot reset before the task deadline. Retry later or provide available provider quota.');
          emit('model_retry_wait', { agent: stage, taskId, retry: retries, waitMs });
          await bounded(() => delay(waitMs, undefined, { signal }));
        }
        continue;
      }
      if (!response.value?.toolRequests) return response.value;
      if (!canUseTools) throw new BudgetError('Tool round or tool-call budget exhausted');
      const requests = toolRequestSchema.parse(response.value).toolRequests;
      for (const request of requests) {
        if (usage.toolCalls >= limits.maxToolCalls) throw new BudgetError('Tool-call budget exhausted');
        usage.toolCalls++;
        try {
          const source = await bounded(() => tools.execute(request, signal));
          if (graph.sources.has(source.id)) throw new Error('Duplicate tool source ID');
          sources.push(source); graph.sources.set(source.id, source);
          const record = { stage, taskId, call: callId, request, source };
          toolResults.push(record); toolHistory.push(record); emit('tool_completed', record);
        } catch (error) {
          if (signal.aborted) throw error;
          const record = { stage, taskId, call: callId, request, error: error.message };
          toolResults.push(record); toolHistory.push(record); emit('tool_failed', record);
        }
      }
      toolRound++;
    }
  }
  const context = () => ({ prompt, sources, criteria: plan.criteria, plan: plan.tasks });
  function fallbackCriteria(request) {
    const lead = request.split(/\.(?=\s|$)/, 1)[0].trim();
    const criteria = [lead || request];
    const analyze = request.match(/\banaly[sz]e\s+(.+?)(?=\.\s*(?:recommend|produce|provide|return)\b|$)/i);
    if (analyze) {
      const items = analyze[1].replace(/,?\s+and\s+/gi, ', ').split(',').map(item => item.trim()).filter(item => item.length > 2);
      if (items.length > 1) criteria.push(...items.map(item => `Analyze ${item}`));
    }
    const recommend = request.match(/\b(recommend|propose)\s+(.+?)(?:\.|$)/i);
    if (recommend) criteria.push(`${recommend[1][0].toUpperCase()}${recommend[1].slice(1)} ${recommend[2].trim()}`);
    return [...new Set(criteria)].slice(0, 20);
  }
  async function work(task, feedback) {
    taskStates[task.id] = 'running';
    const inbox = messages.filter(m => m.to === task.id && !m.delivered);
    const local = model.provider === 'ollama';
    const research = model.requiredSpecialists && plan.tasks[0].id === task.id;
    const priorClaimIds = graph.snapshot().filter(claim => claim.taskId !== task.id).map(claim => claim.id);
    const workSchema = findingSchema.safeExtend({
      claims: z.array(findingSchema.shape.claims.element.extend({
        ...(local ? { text: z.string().min(1).max(research ? 600 : 512), evidence: findingSchema.shape.claims.element.shape.evidence.unwrap().min(1), assumptions: z.array(z.string()).max(0).default([]), dependsOn: priorClaimIds.length ? z.array(z.enum(priorClaimIds)).max(priorClaimIds.length).default([]) : z.array(z.string()).max(0).default([]) } : {}),
        ...(research ? { kind: z.literal('fact').default('fact') } : {}),
      })).max(local ? 4 : 30),
      ...(local ? { summary: z.string().max(240), messages: z.array(z.object({ to: z.enum(plan.tasks.map(t => t.id)), text: z.string().min(1).max(4000) })).max(limits.maxMessageRounds ? 12 : 0).default([]) } : {}),
    }).superRefine((finding, ctx) => {
      // Validate before replacing live evidence, so malformed dependencies can
      // be corrected without poisoning the graph or aborting the entire team.
      const candidate = new EvidenceGraph(sources);
      candidate.claims = structuredClone(graph.claims);
      try { candidate.replace(task.id, finding); candidate.checkStructure(); }
      catch (error) { ctx.addIssue({ code: 'custom', path: ['claims'], message: `${error.message}. Use existing taskId:claimId references, or [] for direct source-backed claims.` }); }
      finding.messages.forEach((message, index) => {
        if (!plan.tasks.some(t => t.id === message.to)) ctx.addIssue({ code: 'custom', path: ['messages', index, 'to'], message: 'Recipient must be an existing task ID.' });
      });
    });
    const finding = await call('specialist', {
      ...context(), task, feedback,
      priorFinding: findings.get(task.id),
      dependencies: task.dependsOn.map(id => local
        ? { taskId: id, premises: (findings.get(id)?.claims ?? []).map(claim => ({ reference: `${id}:${claim.id}`, statement: claim.text, evidence: claim.evidence })) }
        : { taskId: id, finding: findings.get(id) }),
      inbox,
      ...(model.provider === 'ollama' && !limits.maxMessageRounds ? { communication: 'Peer discussion is disabled. Return messages: [].' } : {}),
    }, workSchema);
    for (const message of finding.messages) if (!plan.tasks.some(t => t.id === message.to)) throw new Error('Message recipient is not in the plan');
    graph.replace(task.id, finding); findings.set(task.id, finding);
    taskStates[task.id] = 'completed';
    for (const message of inbox) { message.delivered = true; emit('message_delivered', { messageId: message.id, taskId: task.id, from: message.from }); }
    for (const message of finding.messages) {
      if (messages.some(m => m.from === task.id && m.to === message.to && m.text === message.text)) continue;
      const record = { ...message, id: `message_${messages.length + 1}`, from: task.id, delivered: false };
      messages.push(record); emit('message_sent', record);
    }
    emit('specialist_completed', { taskId: task.id, finding });
  }
  function expandTasks(selected) {
    const expanded = new Set(selected);
    let changed;
    do {
      changed = false;
      for (const task of plan.tasks) if (!expanded.has(task.id) && task.dependsOn.some(d => expanded.has(d))) {
        expanded.add(task.id); changed = true;
      }
    } while (changed);
    return expanded;
  }
  async function execute(selected, feedback) {
    const pending = new Set(selected);
    const failures = [];
    for (const id of selected) taskStates[id] = 'pending';
    const failed = new Set(Object.keys(taskStates).filter(id => ['failed', 'blocked'].includes(taskStates[id])));
    while (pending.size) {
      let blocked;
      do {
        blocked = false;
        for (const task of plan.tasks) if (pending.has(task.id) && task.dependsOn.some(id => failed.has(id))) {
          blocked = true;
          pending.delete(task.id); failed.add(task.id);
          taskStates[task.id] = 'blocked';
          emit('specialist_blocked', { taskId: task.id, reason: 'dependency_failed' });
          limitations.push(`Specialist ${task.id} was blocked by a failed dependency.`);
        }
      } while (blocked);
      if (!pending.size) break;
      const ready = plan.tasks.filter(t => pending.has(t.id) && t.dependsOn.every(d => !pending.has(d)));
      if (!ready.length) throw new Error('No runnable tasks');
      // A local runner commonly has one inference slot. Parallel requests spend
      // their timeout queued behind one another; explicit sequential execution
      // must also honor its name when the plan has independent tasks.
      const results = [];
      if (input.execution === 'sequential' || model.provider === 'ollama') {
        for (const task of ready) results.push((await Promise.allSettled([work(task, feedback)]))[0]);
      } else results.push(...await Promise.allSettled(ready.map(t => work(t, feedback))));
      results.forEach((result, index) => {
        const task = ready[index];
        pending.delete(task.id);
        if (result.status !== 'rejected') return;
        failed.add(task.id);
        taskStates[task.id] = 'failed';
        if (result.reason instanceof BudgetError || signal.aborted) throw result.reason;
        const detail = { taskId: task.id, ...errorDetails(result.reason) };
        failures.push(detail);
        limitations.push(`Specialist ${task.id} failed after bounded retries; remaining agents continued with available evidence.`);
        emit('specialist_failed', detail);
      });
    }
    graph.checkStructure();
    return failures;
  }
  try {
    await bootstrapWebEvidence();
    // Team mode must stay multi-agent by default.  The previous `auto` shortcut
    // silently converted short factual prompts into a one-specialist extractive
    // run whenever the provider preferred compact output.  That made the UI
    // appear to run a single agent even though the caller selected the team.
    // Keep the fast path available, but require callers to opt into it.
    const extractive = mode === 'team' && ablation === 'none' && input.execution === 'extractive';
    if (extractive) {
      plan = { criteria: [prompt], tasks: [{ id: 'facts', role: 'Evidence specialist', instruction: prompt, dependsOn: [] }] };
      taskStates.facts = 'running';
      emit('planned', { plan, execution: 'extractive' });
      const extractionContext = { prompt, sources, task: plan.tasks[0], instruction: 'Answer with a few concise facts covering every requested item. Each claim.text MUST be an exact verbatim excerpt from its cited source, identical to evidence.quote, including punctuation. Do not paraphrase. Return no claims if the sources do not answer the question. Use empty assumptions, dependsOn and messages.' };
      // In extractive mode the source quotation is the output, not model prose.
      // Preserve the proposal in the trace so this replacement remains visible.
      const selectVerifiedQuotes = finding => ({ ...finding, claims: finding.claims.map(claim => {
        const evidence = claim.evidence.length === 1 ? claim.evidence[0] : undefined;
        if (!evidence || claim.assumptions.length || claim.dependsOn.length ||
            !sources.some(source => source.id === evidence.sourceId && source.text.includes(evidence.quote))) return claim;
        if (claim.text !== evidence.quote) emit('extractive_quote_selected', { claimId: claim.id, proposedText: claim.text, quote: evidence.quote });
        return { ...claim, text: evidence.quote };
      }) });
      let finding = selectVerifiedQuotes(await call('specialist', extractionContext, findingSchema, false));
      for (let round = 0; round < limits.maxRepairRounds && canAfford(1); round++) {
        const invalid = finding.claims.filter(claim => claim.assumptions.length || claim.dependsOn.length || !claim.evidence.length ||
          !claim.evidence.some(e => e.quote === claim.text) ||
          !claim.evidence.every(e => sources.some(source => source.id === e.sourceId && source.text.includes(e.quote))));
        if (!invalid.length) break;
        emit('extractive_repair', { round: round + 1, claimIds: invalid.map(claim => claim.id) });
        try {
          finding = selectVerifiedQuotes(await call('specialist', { ...extractionContext, priorFinding: finding,
            feedback: `Correct these claims: ${invalid.map(claim => claim.id).join(', ')}. Copy exact source text into BOTH text and evidence.quote, including punctuation. Remove assumptions and dependencies. Preserve other valid claims. Omit claims lacking exact source evidence.` }, findingSchema, false));
        } catch (error) {
          if (signal.aborted) throw error;
          limitations.push('Extractive repair failed; the previous finding was retained for evidence checks.');
          break;
        }
      }
      graph.replace('facts', finding); graph.checkStructure();
      taskStates.facts = 'completed';
      emit('specialist_completed', { taskId: 'facts', finding });
      const verdicts = graph.snapshot().map(c => ({ claimId: c.id, supported: c.dependsOn.length === 0 && c.evidence.some(e => e.quote === c.text), reason: 'Deterministic verbatim-source check; no independent semantic review.' }));
      graph.review(verdicts);
      reviews.push({ round: 0, method: 'exact_quote', verdicts, criterionChecks: [] });
      emit('reviewed', { method: 'exact_quote' });
      for (const claim of graph.snapshot()) if (claim.status === 'supported') finalAudit.push({ index: finalAudit.length, text: claim.text, claimIds: [claim.id], accepted: true, reason: 'Exact source quotation copied without generated synthesis.' });
      answer = finalAudit.map(s => `${s.text} [${s.claimIds.join(', ')}]`).join('\n\n');
      limitations.push('Extractive execution: source quotations checked mechanically; relevance, completeness and source truth are not independently reviewed. Use execution=sequential for semantic multi-agent review.');
      coverage = assessCoverage(plan.criteria, [], new Set(), new Set(graph.claims.keys()));
      if (!answer) status = 'limited';
      emit('final_audited', { statements: finalAudit, method: 'exact_quote' });
    } else if (mode === 'baseline') {
      let previous;
      for (let pass = 0; pass < input.baselinePasses; pass++) {
        if (previous && (usage.calls >= limits.maxCalls || limits.maxTotalOutputTokens - usage.reservedOutputTokens < 64)) {
          limitations.push('Baseline stopped at the shared call/output budget.'); break;
        }
        previous = await call('baseline', { prompt, sources, ...(previous ? { previousAnswer: previous, instruction: 'Recheck and improve your answer using the same sources and tools.' } : {}) }, answerSchema);
        answer = previous.answer;
      }
      limitations.push(...previous.limitations, 'Single-agent baseline; no independent review performed.');
    } else {
      // Make the specialist limit part of the provider-enforced response contract as well as
      // validating it below. The planner must consolidate related responsibilities itself.
      const localTaskIds = Array.from({ length: limits.maxAgents }, (_, i) => `task${i + 1}`);
      const plannerTaskSchema = model.provider === 'ollama'
        ? taskSchema.extend({ id: z.enum(localTaskIds), dependsOn: z.array(z.enum(localTaskIds)).max(limits.maxAgents).default([]) })
        : taskSchema;
      const constrainedPlanSchema = planSchema.extend({ tasks: z.array(plannerTaskSchema).min(Math.min(model.requiredSpecialists ?? 1, limits.maxAgents)).max(limits.maxAgents) }).superRefine((value, ctx) => {
        try { validatePlan(value, limits.maxAgents); }
        catch (error) { ctx.addIssue({ code: 'custom', path: ['tasks'], message: error.message }); }
      });
      // Planning does not require a tool round. Sending the plan schema directly lets
      // Groq's strict structured output enforce `tasks.maxItems` at generation time.
      try {
        plan = await call('planner', { prompt, sources, maxAgents: limits.maxAgents,
          ...(model.provider === 'ollama' ? { instruction: `Use only these task IDs: ${localTaskIds.join(', ')}. Split responsibilities across the available specialists. Each task must own part of the requested deliverable. Dependencies refer only to tasks actually included in this plan, never sources or unplanned work. Prefer dependsOn: [] when tasks can read the supplied sources independently. The synthesizer will combine results; do not create a separate synthesis task.` } : {}),
        }, constrainedPlanSchema, false);
      } catch (error) {
        const invalidPlanFormat = error instanceof z.ZodError || (error instanceof ModelError && error.format);
        if (!invalidPlanFormat) throw error;
        plan = constrainedPlanSchema.parse({
          criteria: fallbackCriteria(prompt),
          tasks: [{
            id: 'task1',
            role: 'Consolidated Research and Analysis Specialist',
            instruction: `Address every requirement in the user request using the supplied evidence. Combine research, analysis and reporting responsibilities, cite exact supporting text, and state any unsupported point as a limitation. User request: ${prompt.slice(0, 7000)}`,
            dependsOn: [],
          }, ...(model.requiredSpecialists > 1 && limits.maxAgents > 1 ? [{ id: 'task2', role: 'Analysis Specialist', instruction: `Compare and critically evaluate the source-backed findings, cover every requested deliverable, and provide any requested recommendation as a conditional assessment with cited premises. User request: ${prompt.slice(0, 7000)}`, dependsOn: ['task1'] }] : [])],
        });
        limitations.push('Planner output was malformed after bounded correction; a validated consolidated plan preserved the complete user request.');
        emit('planner_fallback', { reason: 'invalid_output', taskCount: plan.tasks.length });
      }
      validatePlan(plan, limits.maxAgents); emit('planned', { plan });
      await execute(new Set(plan.tasks.map(t => t.id)));
      // No semantic reviewer can validate a claim with no source or tool evidence.
      const initialClaims = graph.snapshot();
      if (!initialClaims.length || initialClaims.every(c => c.evidence.length === 0)) {
        graph.review([]);
        throw new BudgetError('Specialists supplied no evidence. Provide source text or enable retrieval for the required HTTPS hosts; unsupported claims were withheld.');
      }
      const finalCalls = ablation === 'no_review' ? 1 : 2;
      protectedCalls = ablation === 'no_review' ? 1 : 4;
      for (let round = 0; round < limits.maxMessageRounds; round++) {
        const unread = messages.filter(m => !m.delivered);
        if (!unread.length) break;
        const recipients = expandTasks(new Set(unread.map(m => m.to)));
        if (!canAfford(recipients.size + protectedCalls)) { skipOptional('Peer discussion'); break; }
        emit('communication', { round: round + 1, messageIds: unread.map(m => m.id) });
        try { await execute(recipients, { instruction: 'Address the unread messages in your inbox. Preserve valid prior findings.' }); }
        catch (error) {
          if (!(error instanceof BudgetError)) throw error;
          graph.checkStructure(); skipOptional('Peer discussion'); break;
        }
      }
      if (ablation === 'no_review') {
        graph.review(graph.snapshot().map(c => ({ claimId: c.id, supported: true, reason: 'Review disabled for this ablation; only quotation presence was checked.' })));
        for (const claim of graph.claims.values()) if (claim.status === 'supported') claim.status = 'unchecked';
        limitations.push('Review and final semantic audit disabled for this ablation. Evidence presence does not establish support.');
      } else {
        protectedCalls = 3;
        const independent = await call('independent_reviewer', { prompt, sources, criteria: plan.criteria }, answerSchema);
        const maxRounds = ablation === 'no_repair' ? 0 : limits.maxRepairRounds;
        const repairStates = new Set();
        let checkpoint;
        function restoreCheckpoint() {
          graph.claims = structuredClone(checkpoint.claims);
          findings.clear(); for (const [id, finding] of checkpoint.findings) findings.set(id, finding);
          messages.splice(0, messages.length, ...checkpoint.messages);
          plan = checkpoint.plan;
          emit('repair_rolled_back', { reason: 'Optional repair exhausted its budget; retained the last reviewed findings.' });
        }
        for (let round = 0; round <= maxRounds; round++) {
          protectedCalls = finalCalls;
          let review;
          const claimIds = [...graph.claims.keys()];
            const completeReviewSchema = model.provider === 'ollama' && claimIds.length ? reviewSchema.extend({
              targetedIssues: z.array(reviewSchema.shape.targetedIssues.unwrap().element.extend({ taskIds: z.array(z.enum(plan.tasks.map(task => task.id))).min(1), reason: z.string().min(1).max(160) })).default([]),
            verdicts: z.array(reviewSchema.shape.verdicts.element.extend({ claimId: z.enum(claimIds), reason: z.string().min(1).max(160) })).length(claimIds.length),
            criterionChecks: z.array(reviewSchema.shape.criterionChecks.unwrap().element.extend({
                index: z.number().int().min(0).max(plan.criteria.length - 1),
                taskIds: z.array(z.enum(plan.tasks.map(task => task.id))).max(plan.tasks.length).default([]),
              claimIds: z.array(z.enum(claimIds)).max(claimIds.length),
              reason: z.string().min(1).max(160),
            })).length(plan.criteria.length),
          }) : reviewSchema;
          const contextualReviewSchema = completeReviewSchema.superRefine((value, ctx) => {
            const candidate = new EvidenceGraph(sources);
            candidate.claims = structuredClone(graph.claims);
            try {
              candidate.review(value.verdicts);
              assessCoverage(plan.criteria, value.criterionChecks, new Set(), new Set(candidate.claims.keys()));
              const taskIds = new Set(plan.tasks.map(task => task.id));
              if ([...value.targetedIssues, ...value.criterionChecks].some(item => item.taskIds.some(id => !taskIds.has(id)))) throw new Error('Unknown repair task ID');
            } catch (error) { ctx.addIssue({ code: 'custom', message: `${error.message}. Copy full claim IDs and task IDs from the supplied context; use unique zero-based criterion indices.` }); }
          });
          try { review = await call('reviewer', { ...context(), claims: graph.snapshot(), ...(model.provider === 'ollama' ? {} : { findings: Object.fromEntries(findings) }), independent }, contextualReviewSchema, false); }
          catch (error) {
            if (!(error instanceof BudgetError) || !checkpoint) throw error;
            restoreCheckpoint(); skipOptional('Repair'); break;
          }
          graph.review(review.verdicts);
          coverage = assessCoverage(plan.criteria, review.criterionChecks, new Set(graph.snapshot().filter(c => c.status === 'supported').map(c => c.id)), new Set(graph.claims.keys()));
          const taskIds = new Set(plan.tasks.map(t => t.id));
          for (const item of [...review.targetedIssues, ...review.criterionChecks]) if (item.taskIds.some(id => !taskIds.has(id))) throw new Error('Unknown repair task ID');
          for (const check of review.criterionChecks) if (!check.addressed) {
            const reason = `Unmet criterion ${check.index + 1}: ${check.reason}`;
            if (check.taskIds.length) review.targetedIssues.push({ taskIds: check.taskIds, reason });
            else review.issues.push(reason);
          }
          const history = { round, ...review, coverage, evidence: graph.snapshot() };
          reviews.push(history); emit('reviewed', history);
          let affected = graph.affectedTasks();
          for (const issue of review.targetedIssues) issue.taskIds.forEach(id => affected.add(id));
          if (review.issues.length) plan.tasks.forEach(t => affected.add(t.id));
          affected = expandTasks(affected);
          if (!affected.size) break;
          if (round === maxRounds) { limitations.push(...review.issues, ...review.targetedIssues.map(i => i.reason)); break; }
          const state = JSON.stringify({ claims: graph.snapshot().sort((a, b) => a.id.localeCompare(b.id)).map(({ checks, ...claim }) => claim), affected: [...affected].sort(), missing: coverage.filter(c => c.status !== 'covered').map(c => c.index) });
          if (repairStates.has(state)) {
            limitations.push('Repair stopped because findings and unresolved requirements repeated without progress.');
            emit('repair_stalled', { taskIds: [...affected] }); break;
          }
          repairStates.add(state);
          if (!canAfford(affected.size + 1 + finalCalls)) { skipOptional('Repair'); break; }
          checkpoint = structuredClone({ claims: graph.claims, findings, messages, plan });
          if (plan.tasks.length < limits.maxAgents && canAfford(affected.size + 2 + finalCalls)) {
            protectedCalls = affected.size + 1 + finalCalls;
            let adaptation;
            try { adaptation = await call('adaptive_planner', {
              ...context(), unresolved: graph.snapshot().filter(c => c.status !== 'supported'), issues: review.issues, targetedIssues: review.targetedIssues,
              availableSlots: limits.maxAgents - plan.tasks.length,
              instruction: 'Return new specialist tasks only if a missing capability would resolve an issue. Otherwise return tasks: []. Never replace an existing task ID.',
            }, adaptationSchema, false); }
            catch (error) {
              if (!(error instanceof BudgetError)) throw error;
              adaptation = { tasks: [] }; skipOptional('Team expansion');
            }
            const candidate = { ...plan, tasks: [...plan.tasks, ...adaptation.tasks] };
            validatePlan(candidate, limits.maxAgents);
            if (canAfford(affected.size + adaptation.tasks.length + 1 + finalCalls)) {
              plan = candidate; adaptation.tasks.forEach(t => affected.add(t.id));
              if (adaptation.tasks.length) emit('team_expanded', adaptation);
            } else skipOptional('Team expansion');
          }
          emit('repair', { taskIds: [...affected] });
          protectedCalls = 1 + finalCalls;
          try { await execute(affected, { issues: review.issues, targetedIssues: review.targetedIssues, claims: graph.snapshot().filter(c => c.status !== 'supported') }); }
          catch (error) {
            if (!(error instanceof BudgetError)) throw error;
            restoreCheckpoint(); skipOptional('Repair'); break;
          }
        }
      }
      const draft = await call('synthesizer', {
        ...context(), claims: graph.snapshot(), coverage,
        instruction: `Produce a complete, detailed report as individually auditable criterion statements with claim IDs. Use only ${ablation === 'no_review' ? 'unchecked' : 'supported'} claims. For every covered criterion, use every relevant supporting claim and write 2-4 sentences: give the finding, explain its practical implication or trade-off, and preserve important conditions. Bounded interpretations and recommendations are useful only when they follow from the cited claims; label them as assessments or recommendations. Never invent costs, performance, risks, deployments, dates or outcomes. Cite all claims needed for the whole statement. Do not add unrelated references merely to satisfy coverage, do not combine criteria, and omit unsupported assertions. Use an empty statements array if nothing can be established.`,
      }, synthesisSchema, false);
      // Free-form limitations are kept in the record, never mixed into the audited answer.
      limitations.push(...draft.limitations);
      let verdicts = [];
      if (draft.statements.length && ablation !== 'no_review') {
        const completeAuditSchema = model.provider === 'ollama' ? auditSchema.extend({
          verdicts: z.array(auditSchema.shape.verdicts.element.extend({ index: z.number().int().min(0).max(draft.statements.length - 1), reason: z.string().min(1).max(160) })).length(draft.statements.length),
        }) : auditSchema;
        const indexedAuditSchema = completeAuditSchema.superRefine((value, ctx) => {
          const seen = new Set();
          value.verdicts.forEach((verdict, index) => {
            if (verdict.index >= draft.statements.length || seen.has(verdict.index))
              ctx.addIssue({ code: 'custom', path: ['verdicts', index, 'index'], message: `Use a unique zero-based statement index below ${draft.statements.length}` });
            seen.add(verdict.index);
          });
        });
        const audit = await call('final_auditor', {
          prompt, sources, statements: draft.statements, claims: graph.snapshot(),
          instruction: 'For every statement index, check that the entire statement is entailed by its cited supported claims and their evidence. Reject additions, contradictions and overstated certainty. Return one verdict per index.',
        }, indexedAuditSchema, false);
        const seen = new Set();
        for (const verdict of audit.verdicts) {
          if (verdict.index >= draft.statements.length || seen.has(verdict.index)) throw new Error('Invalid final audit index');
          seen.add(verdict.index);
        }
        verdicts = audit.verdicts;
      }
      const accepted = [];
      draft.statements.forEach((statement, index) => {
        const validReferences = statement.claimIds.every(id => graph.claims.get(id)?.status === (ablation === 'no_review' ? 'unchecked' : 'supported'));
        // Do not let a small model pack conclusions from other claims into a
        // criterion slot while citing only that slot's references. This was
        // especially visible with local models that returned a numbered report
        // in the first synthesis slot and caused the final answer to appear
        // complete even though most criteria were unresolved.
        const citedInText = [...graph.claims.keys()].filter(id => statement.text.includes(id));
        const referencesMatchText = citedInText.every(id => statement.claimIds.includes(id));
        const verdict = verdicts.find(v => v.index === index);
        const supported = validReferences && referencesMatchText && (ablation === 'no_review' || verdict?.supported === true);
        finalAudit.push({ index, ...statement, accepted: supported, reason: !validReferences ? 'Missing or unresolved claim reference' : !referencesMatchText ? 'Statement mentions a claim outside its citation list' : verdict?.reason ?? (ablation === 'no_review' ? 'Semantic review disabled' : 'Auditor omitted statement') });
        if (supported) accepted.push(`${statement.text} [${statement.claimIds.join(', ')}]`);
      });
      emit('final_audited', { statements: finalAudit });
      coverage = assessCoverage(plan.criteria, reviews.at(-1)?.criterionChecks ?? [], new Set(finalAudit.filter(s => s.accepted).flatMap(s => s.claimIds)), new Set(graph.claims.keys()));
      answer = accepted.join('\n\n') || 'No supported answer could be established within this run.';
      const gaps = coverage.filter(c => c.status !== 'covered').map(c => `- ${c.criterion}: ${c.reason}`);
      if (gaps.length) answer += `\n\nEvidence gaps:\n${gaps.join('\n')}`;
      // Keep the final answer useful when the evidence is uneven: expose the
      // reviewer's status for every requested criterion instead of silently
      // dropping unresolved parts of the user's task.
      const coverageReport = coverage.map(c => `- ${c.criterion}${c.status === 'covered' ? '' : ` — ${c.reason}`}`);
      if (coverageReport.length) answer += `\n\nCriterion coverage:\n${coverageReport.join('\n')}`;
      if (finalAudit.some(v => !v.accepted)) limitations.push('Final audit withheld one or more unsupported statements.');
      if (!accepted.length) limitations.push('No final statement passed the configured checks.');
    }
  } catch (error) {
    status = error instanceof BudgetError || signal.aborted || error?.code === 'HTTP_429' ? 'limited' : 'failed';
    limitations.push(signal.aborted ? 'Task cancelled or wall-clock deadline reached.' : error.message);
  }
  const unresolved = graph.snapshot().filter(c => c.status !== 'supported');
  for (const id of Object.keys(taskStates)) if (['running', 'pending'].includes(taskStates[id])) taskStates[id] = 'interrupted';
  if (plan && !finalAudit.length) coverage = assessCoverage(plan.criteria, [], new Set(), new Set(graph.claims.keys()));
  const undelivered = messages.filter(m => !m.delivered).length;
  if (undelivered) limitations.push(`${undelivered} peer message(s) remain undelivered within the configured discussion budget.`);
  if (unresolved.length) limitations.push(`${unresolved.length} claim(s) remain unresolved or unchecked; consult the evidence record.`);
  if (!answer) answer = 'No complete answer was produced. See limitations and partial evidence.';
  emit('finished', { status });
  return { status, mode, ablation, answer, limitations: [...new Set(limitations)], plan, taskStates, coverage, evidence: graph.snapshot(), sources, reviews, finalAudit, toolHistory, messages, usage, elapsedMs: Date.now() - started, events };
}
