import { AsyncLocalStorage } from 'node:async_hooks';

export const executionContext = new AsyncLocalStorage();

// Never serialize arbitrary exceptions: remote messages/data can contain prompts
// and credentials. Keep the original exception as cause, log protocol diagnostics.
export function errorDetails(error) {
  const code = typeof error?.code === 'number' || /^[A-Z_]{1,40}$/.test(error?.code ?? '') ? error.code : undefined;
  const known = { '-32000': 'Connection closed', '-32001': 'Request timed out', '-32601': 'Method not found', '-32602': 'Invalid request parameters', '-32603': 'Client internal error' };
  const safeMessages = new Set(['User rejected sampling request', 'User denied sampling request', 'Request cancelled', 'Request canceled', 'This operation was aborted']);
  const message = error?.safeMessage ?? (safeMessages.has(error?.message) ? error.message : known[code]);
  return { errorName: ['Error', 'McpError', 'AbortError', 'TimeoutError', 'ModelError', 'SyntaxError'].includes(error?.name) ? error.name : 'Error',
    errorCode: code, errorMessage: message ?? 'Client or transport error (untrusted message withheld)', messageRedacted: !error?.safeMessage && !safeMessages.has(error?.message) };
}

export function logEvent(event, fields = {}, level = 'info') {
  const record = { timestamp: new Date().toISOString(), level, event, ...executionContext.getStore(), ...fields };
  // stderr is captured by Render and does not corrupt stdio MCP framing.
  process.stderr.write(JSON.stringify(record) + '\n');
}
