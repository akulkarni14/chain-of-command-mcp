// Provider-neutral adapter for servers implementing the chat completions contract.
import { systemPrompt } from './prompts.js';

export class ModelError extends Error {
  constructor(message, { retryable = false, format = false } = {}) {
    super(message); this.retryable = retryable; this.format = format;
  }
}

export class SamplingModel {
  constructor(server) { this.server = server; }
  attach(server) { this.server = server; }
  async complete({ stage, context, schema, maxOutputTokens, signal }) {
    if (!this.server) throw new Error('MCP sampling model is not attached to a client session');
    signal?.throwIfAborted();
    let response;
    try {
      response = await this.server.createMessage({
        systemPrompt: systemPrompt(stage, schema),
        messages: [{ role: 'user', content: { type: 'text', text: JSON.stringify(context) } }],
        maxTokens: maxOutputTokens,
      }, { signal });
    } catch {
      signal?.throwIfAborted();
      throw new ModelError('Connected MCP client does not support sampling or rejected the model request');
    }
    if (response.stopReason === 'maxTokens') throw new Error('Model output exceeded the per-call token limit');
    if (response.content?.type !== 'text') throw new Error('MCP sampling returned no text');
    const json = response.content.text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1');
    try { return { value: JSON.parse(json), usage: null }; }
    catch { throw new ModelError('MCP sampling returned invalid JSON', { format: true }); }
  }
}
export class ChatModel {
  constructor({ baseUrl, model, apiKey = '', fetchImpl = fetch }) {
    if (!baseUrl || !model) throw new Error('Set MODEL_BASE_URL and MODEL_NAME in .env');
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Invalid model endpoint');
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Remote model endpoints require HTTPS');
    this.url = baseUrl.replace(/\/$/, '') + '/chat/completions';
    this.model = model; this.apiKey = apiKey; this.fetch = fetchImpl;
  }
  async complete({ stage, context, schema, maxOutputTokens, signal }) {
    let response;
    const transportError = error => {
      signal?.throwIfAborted();
      const code = error.cause?.code ?? error.code;
      return new ModelError('Model connection interrupted', { retryable: ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(code) });
    };
    try { response = await this.fetch(this.url, {
      method: 'POST', signal, redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}) },
      body: JSON.stringify({
        model: this.model, max_tokens: maxOutputTokens,
        messages: [
          { role: 'system', content: systemPrompt(stage, schema) },
          { role: 'user', content: JSON.stringify(context) },
        ],
      }),
    }); } catch (error) { throw transportError(error); }
    // Do not echo provider error bodies: they may contain credentials or prompts.
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ModelError(`Model request failed (HTTP ${response.status})`, { retryable: [408, 429, 500, 502, 503, 504].includes(response.status) });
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
    try { return { value: JSON.parse(json), usage: data.usage ?? null }; }
    catch { throw new ModelError('Model returned invalid JSON', { format: true }); }
  }
}
