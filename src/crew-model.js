import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { systemPrompt } from './prompts.js';

const root = fileURLToPath(new URL('../', import.meta.url));
export const crewRoles = Object.freeze({ lead: 'Lead', research: 'Research specialist', analysis: 'Analysis specialist', review: 'Reviewer', audit: 'Final auditor' });
const specialistResponsibilities = {
  research: 'Establish source-backed factual premises across ALL subjects or alternatives AND the user constraints. Group related facts about each alternative into one concise claim; do not spend all claim slots on separate metrics for one alternative. Preserve quantities, units and estimate qualifiers. Identify evidence gaps. Own factual investigation, not the final recommendation.',
  analysis: 'Own comparison, trade-offs, critical evaluation, best-fit conditions, and any requested recommendation across ALL alternatives. Compare alternatives explicitly against the user constraints. Cite sources for BOTH sides of each comparison AND its decision constraints. Use claim slots for judgments, not isolated facts already covered by Research. Put requested judgments in claims with kind=assessment and source evidence. The summary is internal and NEVER appears in the final answer: do not leave recommendations only in summary. State decision conditions in the claim text. Cover each requested decision and future condition.',
};

export class CrewModel {
  constructor(provider, onEvent = () => {}) {
    this.providerModel = provider;
    this.provider = provider.provider;
    this.preferCompact = provider.preferCompact;
    this.accountsRequests = true;
    this.requiredSpecialists = 2;
    this.onEvent = onEvent;
    this.specialists = new Map();
  }
  identity(stage, context) {
    if (stage === 'specialist') {
      if (!this.specialists.has(context.task.id)) {
        if (this.specialists.size >= 2) throw new Error('Five-agent workflow permits at most two specialist tasks');
        const position = context.plan ? context.plan.findIndex(task => task.id === context.task.id) : this.specialists.size;
        if (position < 0 || position > 1) throw new Error('Specialist task is outside the fixed team plan');
        this.specialists.set(context.task.id, position ? 'analysis' : 'research');
      }
      return this.specialists.get(context.task.id);
    }
    return { planner: 'lead', adaptive_planner: 'lead', synthesizer: 'lead', independent_reviewer: 'review', reviewer: 'review', final_auditor: 'audit' }[stage];
  }
  async complete(request) {
    request.signal?.throwIfAborted();
    if (this.pending) throw new Error('CrewAI worker already has an active assignment');
    const agentId = this.identity(request.stage, request.context);
    if (!agentId) throw new Error('Unsupported CrewAI assignment');
    if (!this.child) this.start();
    this.onEvent({ stage: 'crew_assignment_started', agentId, role: crewRoles[agentId], assignment: request.stage, taskId: request.context.task?.id });
    return new Promise((resolve, reject) => {
      let usage, settled = false, modelCalls = 0, inFlight = false;
      const abort = () => finish(request.signal.reason);
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        request.signal?.removeEventListener('abort', abort);
        this.pending = undefined;
        if (error) { this.onEvent({ stage: 'crew_assignment_failed', agentId, assignment: request.stage }); this.close(); reject(error); }
        else { this.onEvent({ stage: 'crew_assignment_completed', agentId, assignment: request.stage, modelCalls }); resolve({ value, usage }); }
      };
      this.pending = async message => {
        try {
          if (message.type === 'model_call') {
            if (inFlight) throw new Error('CrewAI worker requested overlapping inference');
            inFlight = true;
            modelCalls++;
            if (!this.providerModel.accountsRequests) request.beforeRequest();
            const response = await this.providerModel.complete({ ...request,
              context: { ...request.context,
                ...(request.stage === 'planner' ? { specialistAssignments: Object.entries(specialistResponsibilities).slice(0, request.context.maxAgents).map(([id, responsibility], index) => ({ agentId: id, taskId: `task${index + 1}`, role: crewRoles[id], responsibility })), teamInstruction: 'Use these persistent specialist roles in this order. Research covers all alternatives; analysis owns comparisons and requested decisions. Specialize their task instructions for this request without dropping any requested subject or deliverable.' } : {}),
                crewAgent: { id: agentId, role: crewRoles[agentId], ...(specialistResponsibilities[agentId] ? { responsibility: specialistResponsibilities[agentId] } : {}) } } });
            if (Number.isFinite(response.usage?.total_tokens)) usage = { total_tokens: (usage?.total_tokens ?? 0) + response.usage.total_tokens };
            request.signal?.throwIfAborted();
            if (settled) return;
            this.child?.stdin.write(JSON.stringify({ type: 'model_result', value: response.value }) + '\n');
            inFlight = false;
          } else if (message.type === 'result') {
            if (!modelCalls || inFlight) throw new Error('CrewAI worker returned a result without completed inference');
            finish(null, message.value);
          }
          else if (message.type === 'error') finish(new Error(message.message));
        } catch (error) { finish(error); }
      };
      request.signal?.addEventListener('abort', abort, { once: true });
      if (request.signal?.aborted) return abort();
      this.child.stdin.write(JSON.stringify({ agentId, instruction: systemPrompt(request.stage, request.schema) }) + '\n');
    });
  }
  start() {
    const local = fileURLToPath(new URL(process.platform === 'win32' ? '../.venv/Scripts/python.exe' : '../.venv/bin/python', import.meta.url));
    const python = process.env.CREWAI_PYTHON || (existsSync(local) ? local : 'python3');
    const env = { ...process.env, CREWAI_TRACING_ENABLED: 'false', OTEL_SDK_DISABLED: 'true', CREWAI_TELEMETRY_DISABLED: 'true', PYTHONUTF8: '1', CREWAI_STORAGE_DIR: join(root, '.runtime', 'crewai', randomUUID()) };
    for (const key of Object.keys(env)) if (/KEY|TOKEN|SECRET|PASSWORD/i.test(key)) delete env[key];
    this.child = spawn(python, ['-m', 'crew_app.main'], { cwd: root, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const child = this.child;
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      if (this.child !== child) return;
      try { const message = JSON.parse(line); if (message.type !== 'ready') void this.pending?.(message); }
      catch { void this.pending?.({ type: 'error', message: 'Invalid CrewAI worker response' }); }
    });
    this.child.stderr.on('data', () => {});
    this.child.stdin.on('error', () => {});
    child.on('error', () => { if (this.child === child) void this.pending?.({ type: 'error', message: 'Cannot start CrewAI Python worker; run uv sync first' }); });
    child.on('exit', () => { if (this.child === child) void this.pending?.({ type: 'error', message: 'CrewAI worker exited before completing the assignment' }); });
  }
  close() {
    const child = this.child;
    this.child = undefined;
    child?.kill();
  }
}
