// Provider-neutral adapter for servers implementing the chat completions contract.
import { systemPrompt } from './prompts.js';
import { executionContext, logEvent, errorDetails } from './logging.js';

// Local models select exact excerpts instead of spending tokens copying them.
// Claims remain model-written and still require semantic review in the engine.
function excerptContract(context, schema) {
  const contract = JSON.parse(schema);
  const finding = contract.properties?.claims ? contract : contract.anyOf?.find(branch => branch.properties?.claims);
  if (!finding || !context.sources?.length) return { context, schema };
  const excerpts = new Map();
  const sources = context.sources.map(({ text, ...source }) => ({ ...source, excerpts: (text.match(/[^\r\n]+/g) ?? [])
    // Search adapters prepend result labels, titles and URLs. They are useful
    // metadata, but make poor premises and local models often select the first
    // line instead of the substantive evidence below it.
    .filter(line => !/^\s*(?:result\s+\d+|title\s*:|url\s*:|authors?\b|updated\s+on\s*:)/i.test(line.trim()))
    .flatMap(line => {
    const parts = [];
    for (let start = 0; start < line.length;) {
      let end = Math.min(start + 600, line.length);
      if (end < line.length) { const space = line.lastIndexOf(' ', end); if (space > start) end = space; }
      const quote = line.slice(start, end).trim();
      start = end;
      if (!quote) continue;
      const id = `e${excerpts.size + 1}`;
      excerpts.set(id, { sourceId: source.id, quote });
      parts.push({ id, text: quote });
    }
    return parts;
  }) }));
  if (!excerpts.size) return { context, schema };
  finding.properties.claims.items.properties.evidence = { type: 'array', items: { type: 'string', enum: [...excerpts.keys()] }, minItems: 1, maxItems: 20 };
  const extractiveResearch = context.crewAgent?.id === 'research';
  const claimsOnlyAnalysis = context.crewAgent?.id === 'analysis';
  let researchSlots = [];
  if (extractiveResearch) {
    const maxClaims = finding.properties.claims.maxItems ?? 4;
    const item = finding.properties.claims.items;
    for (const key of ['text', 'kind', 'assumptions', 'dependsOn']) delete item.properties[key];
    item.required = ['id', 'evidence'];
    item.properties.evidence.maxItems = 1;
    if (sources.length <= maxClaims) {
      researchSlots = sources.map((source, index) => ({ key: source.id, id: `premise${index + 1}`, excerpts: source.excerpts.map(excerpt => excerpt.id) }));
      finding.properties.claims = {
        type: 'object', required: researchSlots.map(slot => slot.key), additionalProperties: false,
        properties: Object.fromEntries(researchSlots.map(slot => [slot.key, slot.excerpts.length ? { anyOf: [{ type: 'string', enum: slot.excerpts }, { type: 'null' }] } : { type: 'null' }])),
      };
    }
  }
  if (claimsOnlyAnalysis) {
    delete finding.properties.summary;
    finding.required = (finding.required ?? []).filter(key => key !== 'summary');
  }
  return { context: { ...context, sources }, schema: JSON.stringify(contract), excerpts, extractiveResearch, researchSlots, claimsOnlyAnalysis };
}

// Fixed object slots prevent duplicated or omitted review IDs in small models.
// Only the representation changes: every verdict is still supplied by the model.
function indexedReviewContract(stage, context, schema) {
  const contract = JSON.parse(schema), fields = [];
  const indexField = (field, keyName, keys) => {
    const items = contract.properties?.[field]?.items;
    if (!items || !keys.length) return;
    const entry = structuredClone(items);
    delete entry.properties[keyName];
    entry.required = (entry.required ?? []).filter(key => key !== keyName);
    const definition = `coc_indexed_${field}`;
    contract.$defs = { ...contract.$defs, [definition]: entry };
    contract.properties[field] = { type: 'object', properties: Object.fromEntries(keys.map(key => [key, { $ref: `#/$defs/${definition}`, ...(field === 'criterionChecks' ? { description: `Acceptance criterion ${key}: ${context.criteria[Number(key)]}` } : {}) }])), required: keys, additionalProperties: false };
    fields.push({ field, keyName, keys });
  };
  if (stage === 'reviewer') {
    indexField('verdicts', 'claimId', (context.claims ?? []).map(claim => claim.id));
    indexField('criterionChecks', 'index', (context.criteria ?? []).map((_, index) => String(index)));
  } else if (stage === 'final_auditor') {
    indexField('verdicts', 'index', (context.statements ?? []).map((_, index) => String(index)));
  }
  return { schema: fields.length ? JSON.stringify(contract) : schema, fields };
}

// Preserve the reviewer's citation mapping through synthesis. The model writes
// each statement or abstains; final audit still decides whether it is supported.
function criterionSynthesisContract(context, schema) {
  const contract = JSON.parse(schema);
  const item = contract.properties?.statements?.items;
  const coverage = context.coverage?.filter(row => row.status === 'covered');
  if (!item || !coverage?.length) return { schema, slots: [] };
  const supported = new Set((context.claims ?? []).filter(claim => claim.status === 'supported').map(claim => claim.id));
  if (coverage.some(row => !row.claimIds.length || row.claimIds.some(id => !supported.has(id))))
    throw new ModelError('Synthesis coverage contains an unsupported reference');
  const entry = structuredClone(item);
  delete entry.properties.claimIds;
  entry.required = entry.required.filter(key => key !== 'claimIds');
  const slots = coverage.map(row => ({ key: String(row.index), claimIds: [...row.claimIds], criterion: row.criterion }));
  contract.$defs = { ...contract.$defs, coc_statement: entry };
  contract.properties.statements = {
    type: 'object', additionalProperties: false, required: slots.map(slot => slot.key),
    properties: Object.fromEntries(slots.map(slot => [slot.key, {
      description: `Answer this criterion: ${slot.criterion}. Use every relevant reviewed claim listed here: ${slot.claimIds.join(', ')}. Write a self-contained mini-section of 2-4 sentences: state the finding, explain its practical implication or trade-off, and preserve important conditions. A bounded inference is allowed only when it follows from the claims; label it as an implication, assessment, or recommendation. Never invent costs, performance, risks, deployments, dates or outcomes. Return null when the claims cannot support a useful scoped answer.`,
      anyOf: [{ $ref: '#/$defs/coc_statement' }, { type: 'null' }],
    }])),
  };
  return { schema: JSON.stringify(contract), slots };
}

export class ModelError extends Error {
  constructor(message, { retryable = false, format = false } = {}) {
    super(message); this.name = 'ModelError'; this.safeMessage = message; this.retryable = retryable; this.format = format;
  }
}

export class SamplingModel {
  constructor(server, { requestBound = false, timeoutMs = Number(process.env.SAMPLING_TIMEOUT_MS || 45000) } = {}) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) throw new Error('SAMPLING_TIMEOUT_MS must be between 1 and 300000');
    this.server = server; this.requestBound = requestBound; this.timeoutMs = timeoutMs;
    this.pending = new Set(); this.active = new Map(); this.lifecycle = new AbortController();
  }
  attach(server) { this.server = server; }
  disconnect() { this.lifecycle.abort(Object.assign(new Error('MCP session disconnected'), { code: -32000 })); }
  abortRequest(id) {
    for (const controller of this.active.get(id) ?? []) controller.abort(Object.assign(new Error('MCP response stream disconnected'), { code: -32000 }));
  }
  assertSupported() {
    if (!this.server?.getClientCapabilities()?.sampling) {
      const error = new ModelError('MCP client did not advertise the sampling capability. Tool discovery alone does not enable model execution.');
      error.code = 'SAMPLING_UNSUPPORTED'; error.safeMessage = error.message;
      throw error;
    }
  }
  // Each polling tool call drains only the batch already queued for its task.
  // All requests settle before the associated tools/call response closes.
  async pump(taskId, extra) {
    const batch = [...this.pending].filter(entry => entry.taskId === taskId);
    await Promise.allSettled(batch.map(entry => {
      this.pending.delete(entry);
      return entry.run(extra);
    }));
  }
  async complete({ stage, context, schema, maxOutputTokens, signal }) {
    const metadata = { ...executionContext.getStore(), stage };
    const started = Date.now();
    const controller = new AbortController();
    const combined = AbortSignal.any([controller.signal, this.lifecycle.signal, ...(signal ? [signal] : [])]);
    const timer = setTimeout(() => controller.abort(Object.assign(new Error('Sampling deadline exceeded'), { code: -32001 })), this.timeoutMs);
    let entry, sentAt;
    let response;
    try {
      combined.throwIfAborted();
      this.assertSupported();
      const params = {
        systemPrompt: systemPrompt(stage, schema),
        messages: [{ role: 'user', content: { type: 'text', text: JSON.stringify(context) } }],
        maxTokens: maxOutputTokens,
      };
      response = await new Promise((resolve, reject) => {
        const abort = () => reject(combined.reason);
        combined.addEventListener('abort', abort, { once: true });
        const finish = fn => value => { combined.removeEventListener('abort', abort); fn(value); };
        entry = { taskId: metadata.taskId, run: async extra => {
          if (combined.aborted) return;
          sentAt = Date.now();
          const requestController = new AbortController();
          const active = this.active.get(extra?.requestId) ?? new Set();
          active.add(requestController); this.active.set(extra?.requestId, active);
          logEvent('sampling_started', { ...metadata, timeoutMs: this.timeoutMs, requestBound: this.requestBound });
          try {
            const requestSignal = AbortSignal.any([combined, requestController.signal, ...(extra?.signal ? [extra.signal] : [])]);
            let onAbort;
            const aborted = new Promise((_, fail) => {
              onAbort = () => fail(requestSignal.reason);
              requestSignal.addEventListener('abort', onAbort, { once: true });
              if (requestSignal.aborted) onAbort();
            });
            let result;
            try {
              requestSignal.throwIfAborted();
              result = await Promise.race([this.server.createMessage(params, { signal: requestSignal, timeout: this.timeoutMs, ...(extra ? { relatedRequestId: extra.requestId } : {}) }), aborted]);
            } finally { requestSignal.removeEventListener('abort', onAbort); }
            finish(resolve)(result);
          } catch (error) { finish(reject)(error); }
          finally { active.delete(requestController); if (!active.size) this.active.delete(extra?.requestId); }
        } };
        if (this.requestBound) {
          this.pending.add(entry);
          logEvent('sampling_queued', { ...metadata, timeoutMs: this.timeoutMs });
        } else void entry.run();
      });
    if (response.stopReason === 'maxTokens') throw new ModelError('Model output exceeded the per-call token limit');
    if (response.content?.type !== 'text') throw new ModelError('MCP sampling returned no text');
    const json = response.content.text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1');
    try {
      const value = JSON.parse(json);
      logEvent('sampling_completed', { ...metadata, durationMs: Date.now() - started });
      return { value, usage: null };
    }
    catch (cause) { const error = new ModelError('MCP sampling returned invalid JSON', { format: true }); error.cause = cause; throw error; }
    } catch (cause) {
      const reason = combined.aborted ? combined.reason : cause;
      const category = reason?.code === -32001 ? 'timeout' : this.lifecycle.signal.aborted || reason?.code === -32000 ? 'disconnected' : signal?.aborted || reason?.name === 'AbortError' ? 'cancelled' : cause?.code === 'SAMPLING_UNSUPPORTED' ? 'unsupported' : cause?.format ? 'invalid_response' : 'rejected';
      logEvent('sampling_failed', { ...metadata, durationMs: Date.now() - started, requestDurationMs: sentAt ? Date.now() - sentAt : 0, phase: sentAt ? 'response' : 'queue', timeoutMs: this.timeoutMs, category, ...errorDetails(reason) }, 'error');
      const error = new ModelError(`MCP sampling ${category}: ${errorDetails(reason).errorMessage}`, { format: cause?.format });
      error.name = 'ModelError'; error.cause = cause; error.code = cause?.code ?? reason?.code; error.safeMessage = error.message;
      throw error;
    } finally { clearTimeout(timer); if (entry) this.pending.delete(entry); }
  }
}
export class ChatModel {
  constructor({ baseUrl, model, apiKey = '', fetchImpl = fetch, timeoutMs = 30000, provider = 'compatible', requestOptions = {}, structuredOutput = false, strictStructuredOutput = false, ollamaFormat = 'schema' }) {
    if (!baseUrl || !model) throw new Error('Set MODEL_BASE_URL and MODEL_NAME in .env');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) throw new Error('Model timeout must be between 1 and 300000 milliseconds');
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Invalid model endpoint');
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Remote model endpoints require HTTPS');
    this.url = baseUrl.replace(/\/$/, '') + '/chat/completions';
    this.model = model; this.apiKey = apiKey; this.fetch = fetchImpl; this.timeoutMs = timeoutMs; this.provider = provider; this.requestOptions = requestOptions; this.structuredOutput = structuredOutput; this.strictStructuredOutput = strictStructuredOutput;
    this.accountsRequests = true;
    if (!['json', 'schema'].includes(ollamaFormat)) throw new Error('ollamaFormat must be json or schema');
    this.ollamaFormat = ollamaFormat;
  }
  async complete({ stage, context, schema, maxOutputTokens, signal, beforeRequest }, { apiKey = this.apiKey } = {}) {
    const compact = this.provider === 'ollama' && stage === 'specialist' ? excerptContract(context, schema) : { context, schema };
    context = compact.context;
    schema = compact.schema;
    const indexed = this.provider === 'ollama' ? indexedReviewContract(stage, context, schema) : { schema, fields: [] };
    schema = indexed.schema;
    const synthesis = this.provider === 'ollama' && stage === 'synthesizer' ? criterionSynthesisContract(context, schema) : { schema, slots: [] };
    schema = synthesis.schema;
    // Keep the structured contract on correction attempts; validate again in the engine.
    const strictOnWire = this.strictStructuredOutput;
    // Groq can reject a valid request when constrained generation fails inside
    // the provider. On the engine's format correction, use JSON-object mode as
    // a transport fallback; the complete schema is still validated by Zod in
    // engine.js before any finding is accepted.
    const groqFormatFallback = this.provider === 'groq' && Boolean(context?.outputCorrection);
    // Strict output requires an object root; nest tool unions only on the wire.
    // Groq rejects JSON Schema's URI format. Zod still validates URLs in the engine.
    const responseSchema = this.structuredOutput ? JSON.parse(schema, (key, value) => {
      if (strictOnWire && key === 'format' && value === 'uri') return undefined;
      // Ollama compiles length ceilings into grammar repetitions. Large text
      // limits can crash its runner; the engine still validates the full schema.
      if (this.provider === 'ollama' && (key === 'pattern' || (['maxLength', 'minLength'].includes(key) && value > 256) || (['maxItems', 'minItems'].includes(key) && value > 12))) return undefined;
      return value;
    }) : undefined;
    const wrapped = strictOnWire && Array.isArray(responseSchema?.anyOf);
    const wireSchema = wrapped ? {
      type: 'object', properties: { result: responseSchema },
      required: ['result'], additionalProperties: false,
    } : responseSchema;
    const normalize = node => {
      if (!node || typeof node !== 'object') return;
      if (node.properties) { node.required = Object.keys(node.properties); node.additionalProperties = false; }
      delete node.default;
      for (const value of Object.values(node)) if (Array.isArray(value)) value.forEach(normalize); else normalize(value);
    };
    if (strictOnWire) normalize(wireSchema);
    const localGuidance = this.provider === 'ollama' ? ` Keep the response concise enough to finish within ${maxOutputTokens} tokens. Do not repeat the task or source documents in summaries. Planner: obey maxAgents, combining related responsibilities if needed. Specialist: use 2-4 substantial claims with evidence; include a brief summary only if the schema has that field. Answer the task; do not restate instructions as claims. Claims derived directly from sources have dependsOn: []; claim dependencies must use existing taskId:claimId references, never bare task IDs. Synthesizer: write a complete 2-4 sentence mini-section for every assigned criterion, using every relevant assigned claim and explaining the supported practical implication or trade-off. Keep each statement focused on its own criterion; never return a numbered report covering other criteria, never omit a covered criterion, and never mention claim IDs that are not assigned to that statement. Reviewer and auditor: use short reasons but assess every item.` : '';
    const requiredKeys = responseSchema?.required;
    const roleGuidance = context.crewAgent?.responsibility ? ` Persistent role responsibility: ${context.crewAgent.responsibility} Assessments must cite source evidence just like facts, including sources for the user's constraints. Source-backed premises are not assumptions. Claims with unresolved assumptions cannot be released: omit them and explain missing evidence in summary. For bounded recommendations, state explicit decision conditions in the assessment text and return assumptions: []. Do not copy a prior finding as your answer.` : '';
    const wirePrompt = roleGuidance + systemPrompt(stage, schema) + localGuidance + (this.provider === 'ollama' && requiredKeys ? ` Your answer MUST contain these top-level fields: ${requiredKeys.join(', ')}. Populate every field, including criteria for a plan. Return answer data, never schema definitions.` : '') + (compact.researchSlots?.length ? ' Research transport: claims is an object keyed by source ID. Independently consider every source; select one relevant excerpt ID from that source or null if irrelevant. The application copies the selected excerpt verbatim as a premise with a stable ID. Do not generate claim text or recommendations; Analysis interprets the premises.' : compact.extractiveResearch ? ' Research transport: select relevant factual excerpts covering every alternative and constraint. Each claim contains only id and evidence with exactly one excerpt ID. The application copies that excerpt verbatim as the premise; do not generate claim text or recommendations. Analysis will interpret the selected premises.' : compact.excerpts ? ' Transport rule: each claim.evidence is an array of excerpt IDs (e1, e2, etc.) selected from sources. The application expands those IDs to the exact source quotations before review. Cite all excerpts needed to support the entire claim. Do not copy quotation text into evidence. For directly source-backed claims use dependsOn: []; other dependencies must be full IDs of previously established claims from other tasks, never local IDs.' : '') + (wrapped
      ? ' For transport, wrap the chosen response in a single object with the required key "result". Return {"result": <the chosen response>}.' : '');
    let response; const started = Date.now(); const timeout = AbortSignal.timeout(this.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    logEvent('model_request_started', { stage, provider: this.provider, model: this.model, timeoutMs: this.timeoutMs });
    const transportError = error => {
      signal?.throwIfAborted();
      if (timeout.aborted) {
        const failure = new ModelError('Model request timed out', { retryable: true });
        failure.code = 'MODEL_TIMEOUT'; failure.cause = error; return failure;
      }
      const code = error.cause?.code ?? error.code;
      const failure = new ModelError('Model connection interrupted', { retryable: ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(code) });
      failure.cause = error; failure.code = typeof code === 'string' ? code : undefined; return failure;
    };
    beforeRequest?.();
    const nativeOllama = this.provider === 'ollama';
    const messages = [
      { role: 'system', content: wirePrompt },
      { role: 'user', content: JSON.stringify(nativeOllama ? { ...context, responseInstruction: 'Return a populated answer object conforming to the contract, NOT the JSON Schema itself. Do not output $schema, properties, or type definitions.' + (context.crewAgent?.responsibility ? ` Your current assignment: ${context.task?.instruction ?? ''}. Your responsibility: ${context.crewAgent.responsibility} Write your own finding for this role; dependency findings are evidence to examine, not an answer template to copy.` : '') } : context) },
    ];
    const body = nativeOllama ? {
      model: this.model, stream: false, messages,
      // Some native runners crash compiling large schema grammars. JSON mode
      // keeps syntax constrained; the engine still validates the full contract.
      ...(this.structuredOutput ? { format: this.ollamaFormat === 'schema' ? wireSchema : 'json' } : {}),
      options: { num_ctx: 8192, ...this.requestOptions, num_predict: maxOutputTokens },
    } : {
      model: this.model, max_tokens: maxOutputTokens, ...this.requestOptions,
      ...(this.structuredOutput ? { response_format: groqFormatFallback ? { type: 'json_object' } : { type: 'json_schema', json_schema: { name: 'chain_of_command_result', strict: strictOnWire, schema: wireSchema } } } : {}),
      messages,
    };
    const endpoint = nativeOllama ? this.url.replace(/\/(?:v1\/)?chat\/completions$/, '/api/chat') : this.url;
    try { response = await this.fetch(endpoint, {
      method: 'POST', signal: requestSignal, redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify(body),
    }); } catch (error) {
      const failure = transportError(error);
      logEvent('model_request_failed', { stage, provider: this.provider, model: this.model, durationMs: Date.now() - started, timeoutMs: this.timeoutMs, ...errorDetails(failure) }, 'error');
      throw failure;
    }
    // Do not echo provider error bodies: they may contain credentials or prompts.
    if (!response.ok) {
      // Read only a recognized provider code; never retain or log generated text.
      let invalidGeneration = false;
      if (response.status === 400) {
        // Consume the body but never retain or log generated text. Groq uses
        // multiple 400 codes for schema-constrained generation failures.
        try { invalidGeneration = ['json_validate_failed', 'output_parse_failed'].includes((await response.json()).error?.code); } catch {}
      } else await response.body?.cancel().catch(() => {});
      const failure = new ModelError(`Model request failed (HTTP ${response.status})`, { retryable: [408, 429, 500, 502, 503, 504].includes(response.status) });
      failure.format = invalidGeneration;
      failure.code = invalidGeneration ? 'MODEL_INVALID_JSON' : `HTTP_${response.status}`;
      if (response.status === 429) {
        const retryAfter = response.headers.get('retry-after');
        const seconds = retryAfter === null ? NaN : Number(retryAfter);
        const milliseconds = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
        failure.retryAfterMs = Number.isFinite(milliseconds) ? Math.max(0, milliseconds) : 1000;
      }
      logEvent('model_request_failed', { stage, provider: this.provider, model: this.model, durationMs: Date.now() - started, httpStatus: response.status, retryable: failure.retryable, ...errorDetails(failure) }, 'error');
      throw failure;
    }
    let data;
    try { data = await response.json(); }
    catch (error) {
      if (error instanceof SyntaxError) throw new ModelError('Model returned an invalid response envelope', { retryable: true });
      throw transportError(error);
    }
    if (nativeOllama && data.prompt_eval_count >= body.options.num_ctx) {
      const failure = new ModelError('Ollama filled its input context window; refusing a potentially truncated prompt. Increase num_ctx or reduce the supplied context.');
      failure.code = 'MODEL_CONTEXT_TRUNCATED';
      throw failure;
    }
    if (nativeOllama) data = {
      choices: [{ finish_reason: data.done_reason, message: data.message }],
      usage: { prompt_tokens: data.prompt_eval_count ?? 0, completion_tokens: data.eval_count ?? 0, total_tokens: (data.prompt_eval_count ?? 0) + (data.eval_count ?? 0) },
    };
    if (data.choices?.[0]?.finish_reason === 'length') {
      const failure = new ModelError('Model output exceeded the per-call token limit; return fewer, shorter claims and quotations', { format: true });
      failure.code = 'MODEL_OUTPUT_TRUNCATED';
      logEvent('model_request_failed', { stage, provider: this.provider, model: this.model, durationMs: Date.now() - started, ...errorDetails(failure) }, 'error');
      throw failure;
    }
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new Error('Model returned no text');
    const json = content.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1');
    try {
      const parsed = JSON.parse(json);
      if (wrapped && (!parsed || typeof parsed !== 'object' || !Object.hasOwn(parsed, 'result'))) {
        throw new ModelError('Model returned an invalid structured response envelope', { format: true });
      }
      const value = wrapped ? parsed.result : parsed;
      if (compact.researchSlots?.length && !value?.toolRequests) {
        const entries = value?.claims;
        if (!entries || Array.isArray(entries) || Object.keys(entries).length !== compact.researchSlots.length || compact.researchSlots.some(slot => !Object.hasOwn(entries, slot.key)))
          throw new ModelError('Research omitted a required source slot', { format: true });
        value.claims = compact.researchSlots.flatMap(slot => {
          const selected = entries[slot.key];
          if (selected === null) return [];
          if (!slot.excerpts.includes(selected)) throw new ModelError('Research selected an excerpt from the wrong source', { format: true });
          return [{ id: slot.id, evidence: [selected] }];
        });
      }
      if (synthesis.slots.length) {
        const entries = value?.statements;
        if (!entries || Array.isArray(entries) || Object.keys(entries).length !== synthesis.slots.length || synthesis.slots.some(slot => !Object.hasOwn(entries, slot.key)))
          throw new ModelError('Synthesis omitted a required criterion slot', { format: true });
        value.statements = synthesis.slots.flatMap(slot => {
          const statement = entries[slot.key];
          if (statement === null) return [];
          if (!statement || Object.keys(statement).some(key => key !== 'text')) throw new ModelError('Invalid criterion statement', { format: true });
          return [{ ...statement, claimIds: slot.claimIds }];
        });
      }
      if (compact.claimsOnlyAnalysis && Array.isArray(value?.claims)) {
        if (Object.hasOwn(value, 'summary')) throw new ModelError('Analysis conclusions belong in auditable claims, not an internal summary', { format: true });
        value.summary = '';
      }
      for (const { field, keyName, keys } of indexed.fields) {
        const entries = value?.[field];
        if (!entries || Array.isArray(entries) || Object.keys(entries).length !== keys.length || keys.some(key => !Object.hasOwn(entries, key)))
          throw new ModelError('Model omitted or changed a required review slot', { format: true });
        value[field] = keys.map(key => ({ ...entries[key], [keyName]: keyName === 'index' ? Number(key) : key }));
      }
      if (compact.excerpts && Array.isArray(value?.claims)) {
        for (const claim of value.claims) {
          if (!Array.isArray(claim.evidence) || claim.evidence.some(id => !compact.excerpts.has(id))) throw new ModelError('Model returned an unknown evidence excerpt', { format: true });
          if (compact.extractiveResearch && (claim.evidence.length !== 1 || Object.keys(claim).some(key => !['id', 'evidence'].includes(key))))
            throw new ModelError('Research must select one verbatim premise per claim', { format: true });
          claim.evidence = claim.evidence.map(id => ({ ...compact.excerpts.get(id) }));
          if (compact.extractiveResearch) Object.assign(claim, { text: claim.evidence[0].quote, kind: 'fact', assumptions: [], dependsOn: [] });
        }
      }
      const result = { value, usage: data.usage ?? null };
      logEvent('model_request_completed', { stage, provider: this.provider, model: this.model, durationMs: Date.now() - started, usage: data.usage ?? null });
      return result;
    }
    catch (cause) {
      const failure = new ModelError('Model returned invalid JSON', { format: true }); failure.cause = cause;
      logEvent('model_request_failed', { stage, provider: this.provider, model: this.model, durationMs: Date.now() - started, category: 'invalid_json', ...errorDetails(failure) }, 'error');
      throw failure;
    }
  }
}

export class GroqModel extends ChatModel {
  constructor({ apiKey = process.env.GROQ_API_KEY ?? process.env.groq_api_key, backupApiKey = process.env.GROQ_API_KEY_BACKUP ?? process.env.groq_api_key_backup, backupApiKey2 = process.env.GROQ_API_KEY_BACKUP_2 ?? process.env.groq_api_key_backup_2, model = process.env.GROQ_MODEL || 'openai/gpt-oss-20b', fetchImpl = fetch, timeoutMs = Number(process.env.GROQ_TIMEOUT_MS || 30000) } = {}) {
    if (!apiKey) throw new Error('Set GROQ_API_KEY in the server environment');
    super({
      baseUrl: 'https://api.groq.com/openai/v1', model, apiKey, fetchImpl, timeoutMs, provider: 'groq',
      requestOptions: { reasoning_effort: 'low', include_reasoning: false }, structuredOutput: true, strictStructuredOutput: true,
    });
    this.backupApiKey = backupApiKey && backupApiKey !== apiKey ? backupApiKey : undefined;
    this.backupApiKey2 = backupApiKey2 && ![apiKey, this.backupApiKey].includes(backupApiKey2) ? backupApiKey2 : undefined;
    this.preferCompact = true;
    this.cooldowns = new Map();
  }
  async complete(request) {
    const keys = [this.apiKey, this.backupApiKey, this.backupApiKey2].filter(Boolean);
    for (const [index, key] of keys.entries()) {
      if ((this.cooldowns.get(key) ?? 0) > Date.now()) continue;
      if (index > 0) logEvent('model_backup_key_used', { stage: request.stage, provider: 'groq', model: this.model, backupIndex: index, reason: 'previous_key_rate_limited' }, 'warn');
      try { return await super.complete(request, { apiKey: key }); }
      catch (error) {
        if (error?.code !== 'HTTP_429') throw error;
        this.cooldowns.set(key, Date.now() + Math.max(1000, error.retryAfterMs ?? 1000));
      }
    }
    const failure = new ModelError('Model quota is temporarily exhausted', { retryable: true });
    failure.code = 'HTTP_429';
    failure.retryAfterMs = Math.max(0, Math.min(...keys.map(key => this.cooldowns.get(key) ?? 0)) - Date.now());
    throw failure;
  }
}
