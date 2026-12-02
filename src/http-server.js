import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer } from './server.js';
import { GroqModel, SamplingModel } from './model.js';
import { logEvent, errorDetails } from './logging.js';
import { JobStore } from './store.js';
import { ResearchTools } from './tools.js';
import { fileURLToPath, pathToFileURL } from 'node:url';

const maxBody = 1024 * 1024;
const requestLimit = Number(process.env.MCP_REQUESTS_PER_MINUTE || 120);

function headers(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, MCP-Protocol-Version, MCP-Session-Id');
  res.setHeader('Access-Control-Expose-Headers', 'MCP-Session-Id');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
}

async function readJson(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBody) throw Object.assign(new Error('Request body exceeds 1 MB'), { statusCode: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return undefined;
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }); }
}

export async function createHttpServer({ model, store, tools, port = Number(process.env.PORT || 3000), host = process.env.HOST || '0.0.0.0' } = {}) {
  const sessions = new Map();
  const requestCounts = new Map();
  const configuredModel = model ?? new GroqModel();
  const sharedStore = store ?? new JobStore(process.env.DATA_DIR || fileURLToPath(new URL('../.data/tasks', import.meta.url)));
  const sharedTools = tools ?? new ResearchTools({ allowedHosts: (process.env.RESEARCH_ALLOWED_HOSTS ?? '').split(',') });
  // Load once at process start. Loading per session marked live jobs interrupted.
  const jobs = new Map(sharedStore.load().map(job => [job.id, job]));
  const modelMode = configuredModel instanceof SamplingModel ? 'client-sampling' : 'server-provider';
  const app = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    headers(res);
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method === 'GET' && pathname === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ status: 'ok', transport: 'streamable-http', endpoint: '/mcp', authentication: 'none', modelMode })); }
    if (pathname !== '/mcp') { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    const address = req.socket.remoteAddress || 'unknown', now = Date.now();
    const bucket = requestCounts.get(address);
    if (!bucket || now - bucket.startedAt >= 60000) requestCounts.set(address, { startedAt: now, count: 1 });
    else if (++bucket.count > requestLimit) { res.writeHead(429, { 'Retry-After': '60', 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Rate limit exceeded' })); }
    const sessionId = req.headers['mcp-session-id'];
    try {
      if (req.method === 'POST') {
        const body = await readJson(req);
        let session = sessionId && sessions.get(sessionId);
        if (!session) {
          if (sessionId) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Unknown MCP session' })); }
          const sessionModel = configuredModel;
          const id = randomUUID();
          const mcp = createServer(sessionModel, { store: sharedStore, tools: sharedTools, jobs, sessionId: id });
          if (sessionModel instanceof SamplingModel) sessionModel.attach(mcp.server);
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => id });
          await mcp.connect(transport);
          const onclose = transport.onclose;
          transport.onclose = () => { sessions.delete(id); onclose?.(); };
          session = { mcp, transport, model: sessionModel };
          await transport.handleRequest(req, res, body);
          const assigned = res.getHeader('MCP-Session-Id');
          if (assigned) { sessions.set(String(assigned), session); logEvent('session_created', { sessionId: id }); }
          else await mcp.close();
          return;
        }
        res.once('close', () => {
          if (!res.writableFinished && body?.id !== undefined) {
            logEvent('session_stream_disconnected', { sessionId });
            session.model.abortRequest?.(body.id);
          }
        });
        return await session.transport.handleRequest(req, res, body);
      }
      if (req.method === 'GET' || req.method === 'DELETE') {
        const session = sessionId && sessions.get(sessionId);
        if (!session) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Unknown MCP session' })); }
        await session.transport.handleRequest(req, res);
        if (req.method === 'DELETE') sessions.delete(sessionId);
        return;
      }
      res.writeHead(405, { Allow: 'GET, POST, DELETE, OPTIONS', 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
    } catch (error) {
      logEvent('http_request_failed', { ...errorDetails(error) }, 'error');
      if (!res.headersSent) { res.writeHead(error.statusCode || 500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: error.statusCode ? error.message : 'Internal MCP server error' })); }
    }
  });
  await new Promise((resolve, reject) => { app.once('error', reject); app.listen(port, host, resolve); });
  return { server: app, origin: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${app.address().port}`, sessions, close: async () => {
    logEvent('server_stopping');
    for (const session of [...sessions.values()]) {
      try { await session.mcp.close(); }
      catch (error) { logEvent('session_close_failed', errorDetails(error), 'error'); session.model.disconnect?.(); }
      await session.mcp.drain();
    }
    await new Promise(resolve => app.close(resolve));
    logEvent('server_stopped');
  } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const app = await createHttpServer();
    logEvent('server_started', { transport: 'streamable-http', modelMode: 'server-provider', provider: 'groq', model: process.env.GROQ_MODEL || 'openai/gpt-oss-20b' });
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await app.close(); process.exit(0); });
  } catch (error) { logEvent('server_start_failed', errorDetails(error), 'error'); process.exitCode = 1; }
}
