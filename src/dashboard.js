import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createServer } from './server.js';
import { JobStore } from './store.js';
import { DemoModel, demoInput } from './demo-model.js';
import { errorDetails, logEvent } from './logging.js';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);
function timeoutFetch(timeoutMs) {
  return (url, init = {}) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    return fetch(url, { ...init, signal });
  };
}

function numericHttpStatus(error) {
  return Number.isInteger(error?.code) && error.code >= 100 && error.code <= 599 ? error.code : undefined;
}

function networkCode(error) {
  const code = error?.code ?? error?.cause?.code ?? error?.cause?.cause?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,30}$/.test(code) ? code : undefined;
}

function retryableMcpFailure(error) {
  const status = numericHttpStatus(error);
  if (status !== undefined) return [408, 425, 429, 500, 502, 503, 504].includes(status);
  return ['ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(networkCode(error)) || error?.name === 'AbortError' || error?.name === 'TimeoutError';
}

function mcpDiagnostics(error, endpoint, phase, attempt, attempts) {
  const httpStatus = numericHttpStatus(error);
  return {
    phase,
    attempt,
    attempts,
    endpointHost: endpoint.hostname,
    endpointPath: endpoint.pathname,
    ...(httpStatus === undefined ? {} : { httpStatus }),
    ...(networkCode(error) ? { networkCode: networkCode(error) } : {}),
    retryable: retryableMcpFailure(error),
  };
}

function mcpRequestError(cause, diagnostics = {}) {
  const error = new Error('Remote MCP server request failed');
  error.status = 502;
  error.cause = cause;
  error.mcpDiagnostics = diagnostics;
  return error;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function createDashboard({ model, modelName, demo = false, mcpUrl = process.env.MCP_SERVER_URL, mcpTimeoutMs = Number(process.env.MCP_CLIENT_TIMEOUT_MS || 30000), mcpConnectRetries = Number(process.env.MCP_CONNECT_RETRIES || 2), mcpConnectRetryDelayMs = Number(process.env.MCP_CONNECT_RETRY_DELAY_MS || 500), store, tools, port = 0, host = '127.0.0.1', publicOrigin } = {}) {
  const remote = !demo && Boolean(mcpUrl);
  const configured = demo || remote || Boolean(model);
  mcpTimeoutMs = Number.isFinite(mcpTimeoutMs) && mcpTimeoutMs > 0 ? Math.floor(mcpTimeoutMs) : 30000;
  mcpConnectRetries = Number.isFinite(mcpConnectRetries) && mcpConnectRetries >= 0 ? Math.min(5, Math.floor(mcpConnectRetries)) : 2;
  mcpConnectRetryDelayMs = Number.isFinite(mcpConnectRetryDelayMs) && mcpConnectRetryDelayMs >= 0 ? Math.min(5000, Math.floor(mcpConnectRetryDelayMs)) : 500;
  let mcp;
  let transport;
  let endpoint;
  let client;
  if (remote) {
    try { endpoint = new URL(mcpUrl); }
    catch (error) { throw Object.assign(new Error('MCP_SERVER_URL must be a valid HTTP(S) URL'), { cause: error }); }
    if (!['http:', 'https:'].includes(endpoint.protocol)) throw new Error('MCP_SERVER_URL must use HTTP or HTTPS');
    const attempts = mcpConnectRetries + 1;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      client = new Client({ name: 'dashboard-remote-client', version: '0.5.0' });
      transport = new StreamableHTTPClientTransport(endpoint, { fetch: timeoutFetch(mcpTimeoutMs) });
      try {
        await client.connect(transport);
        break;
      } catch (error) {
        const diagnostics = mcpDiagnostics(error, endpoint, 'initialize', attempt, attempts);
        await client.close().catch(() => {});
        if (!diagnostics.retryable || attempt === attempts) throw mcpRequestError(error, diagnostics);
        await sleep(mcpConnectRetryDelayMs * (2 ** (attempt - 1)));
      }
    }
  } else {
    client = new Client({ name: 'dashboard-remote-client', version: '0.5.0' });
    mcp = createServer(model, { store, tools, modelFactory: demo ? () => new DemoModel() : undefined });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await mcp.connect(b); await client.connect(a);
  }
  const token = randomBytes(32).toString('hex');
  const ownedTasks = new Set();
  let origin;
  const call = async (name, args = {}) => {
    let result;
    try { result = await client.callTool({ name, arguments: args }); }
    catch (error) { throw remote ? mcpRequestError(error, { phase: 'tool_call', endpointHost: endpoint?.hostname, endpointPath: endpoint?.pathname }) : error; }
    if (result.isError) throw remote ? mcpRequestError() : Object.assign(new Error(result.content?.[0]?.text || 'Task operation failed'), { status: 400 });
    try { return JSON.parse(result.content?.[0]?.text ?? ''); }
    catch (error) { throw remote ? mcpRequestError(error) : Object.assign(new Error('Invalid task response'), { status: 502, cause: error }); }
  };
  const server = http.createServer(async (req, res) => {
    const send = (status, value, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, {
        'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      });
      res.end(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
    };
    try {
      // Same-origin checks protect the session token. Render deployments set a
      // public HTTPS origin explicitly; local development keeps the loopback
      // origin generated after binding.
      const forwardedProto = String(req.headers['x-forwarded-proto'] || (host === '127.0.0.1' ? 'http' : 'https')).split(',')[0].trim();
      const requestOrigin = `${forwardedProto}://${req.headers.host}`;
      if (requestOrigin !== origin || (req.headers.origin && req.headers.origin !== origin)) return send(403, { error: 'Origin is not allowed' });
      const url = new URL(req.url, origin);
      if (req.method === 'GET' && assets.has(url.pathname)) {
        const [name, type] = assets.get(url.pathname);
        return send(200, await readFile(new URL(`../web/${name}`, import.meta.url)), type);
      }
      if (req.method === 'GET' && url.pathname === '/api/config') return send(200, { token, demo, configured, modelName: demo ? 'Scripted demo' : remote ? 'Remote MCP server' : modelName ?? 'Not configured', demoInput });
      if (req.method === 'GET' && url.pathname === '/api/tasks') return send(200, await call('list_tasks'));
      const match = /^\/api\/tasks\/([a-f0-9-]{36})(?:\/(progress|cancel|trace))?$/.exec(url.pathname);
      if (req.method === 'GET' && match && match[2] !== 'cancel') {
        if (match[2] === 'trace') {
          const offset = Number(url.searchParams.get('offset') || 0), limit = Number(url.searchParams.get('limit') || 50);
          if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) return send(400, { error: 'Invalid trace pagination' });
          return send(200, await call('get_task_trace', { taskId: match[1], offset, limit }));
        }
        return send(200, { ...await call(match[2] === 'progress' ? 'get_task_progress' : 'get_task_result', { taskId: match[1] }), execution: { demo, remote, modelName: demo ? 'scripted-fixture' : remote ? 'Remote MCP server' : modelName } });
      }
      if (req.method === 'POST') {
        if (req.headers['x-session-token'] !== token) return send(403, { error: 'Session token required; reload this page' });
        if (match?.[2] === 'cancel') return send(200, await call('cancel_task', { taskId: match[1] }));
        if (url.pathname === '/api/tasks') {
          if (!configured) return send(503, { error: 'Configure MCP_SERVER_URL and restart, or run npm run dashboard:demo.' });
          if (!String(req.headers['content-type']).startsWith('application/json')) return send(415, { error: 'JSON body required' });
          let size = 0; const chunks = [];
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 1048576) return send(413, { error: 'Task input exceeds 1 MB' });
            chunks.push(chunk);
          }
          let input;
          try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400, { error: 'Invalid JSON' }); }
          if (demo && (input.prompt !== demoInput.prompt || JSON.stringify(input.sources) !== JSON.stringify(demoInput.sources))) return send(400, { error: 'Demo mode only supports the supplied pilot scenario. Use a live model for your own task.' });
          const submitted = await call('submit_task', input);
          if (submitted.taskId) ownedTasks.add(submitted.taskId);
          return send(202, submitted);
        }
      }
      return send(404, { error: 'Not found' });
    } catch (error) { if (!res.headersSent) send(error.status || 500, { error: error.status ? error.message : remote ? 'Remote MCP server operation failed' : 'Local server operation failed' }); }
  });
  server.requestTimeout = 15000; server.headersTimeout = 10000;
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  } catch (error) { await client.close().catch(() => {}); if (mcp) await mcp.close().catch(() => {}); throw error; }
  origin = publicOrigin || `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${server.address().port}`;
  return { origin, close: async () => {
    try {
      const { tasks } = await call('list_tasks');
      for (const task of tasks.filter(t => t.status === 'running' && (!remote || ownedTasks.has(t.taskId)))) await call('cancel_task', { taskId: task.taskId });
    } catch { /* the upstream may already be unavailable during shutdown */ }
    if (remote) await transport?.terminateSession().catch(() => {});
    else { await mcp.drain(); await mcp.close(); }
    await client.close();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const demo = process.argv.includes('--demo');
    const app = await createDashboard({ demo, mcpUrl: process.env.MCP_SERVER_URL,
      store: new JobStore(process.env.DASHBOARD_DATA_DIR || fileURLToPath(new URL(`../.data/dashboard-${demo ? 'demo' : 'live'}`, import.meta.url))),
      port: Number(process.env.PORT || 4310),
      host: process.env.DASHBOARD_HOST || '127.0.0.1',
      publicOrigin: process.env.DASHBOARD_PUBLIC_ORIGIN,
    });
    console.log(`Chain of Command: ${app.origin} (${demo ? 'offline demo' : process.env.MCP_SERVER_URL ? 'remote MCP server' : 'MCP server not configured'})`);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await app.close(); process.exit(0); });
  } catch (error) {
    logEvent('dashboard_start_failed', { phase: 'dashboard_initialization', ...errorDetails(error), ...(error.mcpDiagnostics ?? {}) }, 'error');
    process.exitCode = 1;
  }
}
