import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { runTask } from './engine.js';
import { inputSchema, limitsSchema, sourceSchema } from './schemas.js';
import { SamplingModel } from './model.js';
import { JobStore } from './store.js';
import { ResearchTools } from './tools.js';
import { executionContext, logEvent, errorDetails } from './logging.js';

export function createServer(model, { store, tools = new ResearchTools(), modelFactory, jobs: sharedJobs, sessionId } = {}) {
  const server = new McpServer({ name: 'chain-of-command', version: '0.5.0' });
  const jobs = sharedJobs ?? new Map((store?.load() ?? []).map(job => [job.id, job]));
  const owned = new Set();
  const reply = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  const lookup = id => { const job = jobs.get(id); if (!job) throw new Error('Unknown task ID'); return job; };
  function persist(job) {
    try { store?.save(job); }
    catch (error) { logEvent('task_storage_failed', { taskId: job.id, sessionId, ...errorDetails(error) }, 'error'); job.storageError = 'Task history could not be saved to disk.'; job.controller?.abort(); }
  }
  server.registerTool('submit_task', {
    description: 'Start an evidence-reviewed agent team or baseline. Requires client sampling capability. Returns a task ID immediately; repeatedly call get_task_progress or get_task_result to process client sampling batches until finished.',
    inputSchema: {
      prompt: z.string().min(1).max(30000), sources: z.array(sourceSchema).max(30).optional(),
      limits: limitsSchema.optional(), mode: z.enum(['team', 'baseline']).optional(),
      ablation: z.enum(['none', 'no_review', 'no_repair']).optional(), baselinePasses: z.number().int().min(1).max(30).optional(),
    },
  }, async args => {
    const input = inputSchema.parse(args);
    if ([...jobs.values()].filter(j => j.status === 'running').length >= 4) throw new Error('Four tasks are already running');
    if (jobs.size >= (store?.maxRecords ?? 100)) {
      const oldest = [...jobs].find(([, j]) => j.status !== 'running');
      if (!oldest) throw new Error('Task storage capacity reached');
      store?.remove(oldest[0]); jobs.delete(oldest[0]);
    }
    const id = randomUUID(), controller = new AbortController();
    const job = { id, status: 'running', createdAt: new Date().toISOString(), input, progress: [], controller };
    store?.save(job); jobs.set(id, job); owned.add(id);
    logEvent('task_created', { taskId: id, sessionId, mode: input.mode });
    job.promise = executionContext.run({ taskId: id, sessionId }, () => runTask(input, modelFactory ? modelFactory() : model, event => {
      logEvent('task_stage', { taskId: id, sessionId, stage: event.stage, agent: event.agent, call: event.call, durationMs: event.durationMs });
      job.progress.push(event); persist(job);
    }, controller.signal, { tools }))
      .then(result => {
        job.result = result; job.status = result.status;
        logEvent('task_finished', { taskId: id, sessionId, status: job.status });
        if (job.storageError) result.limitations.push(job.storageError);
        persist(job);
      })
      .catch(error => {
        logEvent('task_failed', { taskId: id, sessionId, ...errorDetails(error) }, 'error');
        job.status = 'failed'; job.result = { status: 'failed', limitations: ['Unexpected task failure.'], events: job.progress }; persist(job);
      });
    return reply({ taskId: id, status: job.status });
  });
  server.registerTool('list_tasks', {
    description: 'List retained task IDs and statuses, including tasks from earlier server sessions.', inputSchema: {},
  }, async () => reply({ tasks: [...jobs.values()].map(j => ({ taskId: j.id, status: j.status, createdAt: j.createdAt })) }));
  server.registerTool('get_task_progress', {
    description: 'Advance queued client sampling for this task, then get status and recent events. Repeat until finished.', inputSchema: { taskId: z.string() },
  }, async ({ taskId }, extra) => { const j = lookup(taskId); await model?.pump?.(taskId, extra); return reply({ taskId, status: j.status, events: j.progress.slice(-20), storageError: j.storageError }); });
  server.registerTool('get_task_result', {
    description: 'Retrieve the audited answer, evidence, review history, tools, limitations and usage.', inputSchema: { taskId: z.string() },
  }, async ({ taskId }, extra) => { const j = lookup(taskId); await model?.pump?.(taskId, extra); return reply(j.result ? { ...j.result, storageError: j.storageError } : { taskId, status: j.status }); });
  server.registerTool('get_task_trace', {
    description: 'Read the full agent activity trace in ordered pages, including call attribution, messages, retries and review decisions.',
    inputSchema: { taskId: z.string(), offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(50) },
  }, async ({ taskId, offset, limit }) => {
    const job = lookup(taskId), total = job.progress.length;
    const events = job.progress.slice(offset, offset + limit);
    return reply({ taskId, status: job.status, events, total, nextOffset: offset + events.length, hasMore: offset + events.length < total });
  });
  server.registerTool('cancel_task', {
    description: 'Cancel a running task and preserve partial results.', inputSchema: { taskId: z.string() },
  }, async ({ taskId }) => {
    const j = lookup(taskId), running = j.status === 'running';
    if (running) { logEvent('task_cancellation_requested', { taskId, sessionId }); j.controller.abort(); }
    return reply({ taskId, cancellationRequested: running });
  });
  server.drain = () => Promise.allSettled([...jobs.values()].map(job => job.promise).filter(Boolean));
  server.server.onclose = () => {
    logEvent('session_disconnected', { sessionId });
    model?.disconnect?.();
    for (const id of owned) {
      const job = jobs.get(id);
      if (job?.status === 'running') {
        logEvent('task_interrupted', { taskId: id, sessionId, reason: 'session_disconnected' });
        job.controller.abort();
      }
    }
  };
  server.server.oninitialized = () => logEvent('session_initialized', { sessionId, samplingSupported: Boolean(server.server.getClientCapabilities()?.sampling) });
  server.server.onerror = error => logEvent('session_error', { sessionId, ...errorDetails(error) }, 'error');
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const model = new SamplingModel(undefined, { requestBound: true });
    const store = new JobStore(process.env.DATA_DIR || fileURLToPath(new URL('../.data/tasks', import.meta.url)));
    const tools = new ResearchTools({ allowedHosts: (process.env.RESEARCH_ALLOWED_HOSTS ?? '').split(',') });
    const server = createServer(model, { store, tools });
    if (model instanceof SamplingModel) model.attach(server.server);
    await server.connect(new StdioServerTransport());
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
