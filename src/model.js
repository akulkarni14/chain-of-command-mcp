// Provider-neutral adapter for servers implementing the chat completions contract.
import { systemPrompt } from './prompts.js';
import { executionContext, logEvent, errorDetails } from './logging.js';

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
  constructor({ baseUrl, model, apiKey = '', fetchImpl = fetch, timeoutMs = 30000, provider = 'compatible', requestOptions = {}, structuredOutput = false, strictStructuredOutput = false }) {
    if (!baseUrl || !model) throw new Error('Set MODEL_BASE_URL and MODEL_NAME in .env');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) throw new Error('Model timeout must be between 1 and 300000 milliseconds');
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Invalid model endpoint');
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Remote model endpoints require HTTPS');
    this.url = baseUrl.replace(/\/$/, '') + '/chat/completions';
    this.model = model; this.apiKey = apiKey; this.fetch = fetchImpl; this.timeoutMs = timeoutMs; this.provider = provider; this.requestOptions = requestOptions; this.structuredOutput = structuredOutput; this.strictStructuredOutput = strictStructuredOutput;
  }
  async complete({ stage, context, schema, maxOutputTokens, signal }, { apiKey = this.apiKey } = {}) {
    // If strict generation itself failed, use JSON Object Mode for the existing
    // bounded format retry. The engine still validates the result with Zod.
    const formatFallback = this.structuredOutput && Boolean(context?.outputCorrection);
    const strictOnWire = this.strictStructuredOutput && !formatFallback;
    // Strict output requires an object root; nest tool unions only on the wire.
    // Groq rejects JSON Schema's URI format. Zod still validates URLs in the engine.
    const responseSchema = this.structuredOutput ? JSON.parse(schema, (key, value) =>
      strictOnWire && key === 'format' && value === 'uri' ? undefined : value) : undefined;
    const wrapped = strictOnWire && Array.isArray(responseSchema?.anyOf);
    const wireSchema = wrapped ? {
      type: 'object', properties: { result: responseSchema },
      required: ['result'], additionalProperties: false,
    } : responseSchema;
    const wirePrompt = systemPrompt(stage, schema) + (wrapped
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
    try { response = await this.fetch(this.url, {
      method: 'POST', signal: requestSignal, redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({
        model: this.model, max_tokens: maxOutputTokens,
        ...this.requestOptions,
        ...(this.structuredOutput && !formatFallback ? { response_format: { type: 'json_schema', json_schema: { name: 'chain_of_command_result', strict: strictOnWire, schema: wireSchema } } } : {}),
        messages: [
          { role: 'system', content: wirePrompt },
          { role: 'user', content: JSON.stringify(context) },
        ],
      }),
    }); } catch (error) {
      const failure = transportError(error);
      logEvent('model_request_failed', { stage, provider: this.provider, model: this.model, durationMs: Date.now() - started, timeoutMs: this.timeoutMs, ...errorDetails(failure) }, 'error');
      throw failure;
    }
    // Do not echo provider error bodies: they may contain credentials or prompts.
    if (!response.ok) {
      // Read only a recognized provider code; never retain or log generated text.
      let invalidGeneration = this.structuredOutput && response.status === 400;
      if (response.status === 400) {
        // Consume the body but never retain or log generated text. Groq uses
        // multiple 400 codes for schema-constrained generation failures.
        try { await response.json(); } catch {}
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
    if (data.choices?.[0]?.finish_reason === 'length') throw new Error('Model output exceeded the per-call token limit');
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new Error('Model returned no text');
    const json = content.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1');
    try {
      const parsed = JSON.parse(json);
      if (wrapped && (!parsed || typeof parsed !== 'object' || !Object.hasOwn(parsed, 'result'))) {
        throw new ModelError('Model returned an invalid structured response envelope', { format: true });
      }
      const result = { value: wrapped ? parsed.result : parsed, usage: data.usage ?? null };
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
  constructor({ apiKey = process.env.GROQ_API_KEY ?? process.env.groq_api_key, backupApiKey = process.env.GROQ_API_KEY_BACKUP ?? process.env.groq_api_key_backup, model = process.env.GROQ_MODEL || 'openai/gpt-oss-20b', fetchImpl = fetch, timeoutMs = Number(process.env.GROQ_TIMEOUT_MS || 30000) } = {}) {
    if (!apiKey) throw new Error('Set GROQ_API_KEY in the server environment');
    super({
      baseUrl: 'https://api.groq.com/openai/v1', model, apiKey, fetchImpl, timeoutMs, provider: 'groq',
      requestOptions: { reasoning_effort: 'low', include_reasoning: false }, structuredOutput: true, strictStructuredOutput: true,
    });
    this.backupApiKey = backupApiKey && backupApiKey !== apiKey ? backupApiKey : undefined;
  }
  async complete(request) {
    try { return await super.complete(request, { apiKey: this.apiKey, credential: 'primary' }); }
    catch (error) {
      if (!this.backupApiKey || error?.code !== 'HTTP_429') throw error;
      logEvent('model_backup_key_used', { stage: request.stage, provider: 'groq', model: this.model, reason: 'primary_rate_limited' }, 'warn');
      try { return await super.complete(request, { apiKey: this.backupApiKey }); }
      catch (backupError) {
        if (backupError?.code === 'HTTP_429') backupError.retryAfterMs = Math.max(error.retryAfterMs ?? 0, backupError.retryAfterMs ?? 0);
        throw backupError;
      }
    }
  }
}
