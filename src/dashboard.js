import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from './server.js';
import { ChatModel } from './model.js';
import { JobStore } from './store.js';
import { ResearchTools } from './tools.js';
import { DemoModel, demoInput } from './demo-model.js';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);
export async function createDashboard({ model, modelName, demo = false, store, tools, port = 0, host = '127.0.0.1', publicOrigin } = {}) {
  const configured = demo || Boolean(model);
  const mcp = createServer(model, { store, tools, modelFactory: demo ? () => new DemoModel() : undefined });
  const client = new Client({ name: 'local-dashboard', version: '0.3.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcp.connect(b); await client.connect(a);
  const token = randomBytes(32).toString('hex');
  let origin;
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) { const error = new Error(result.content?.[0]?.text || 'Task operation failed'); error.status = 400; throw error; }
    return JSON.parse(result.content[0].text);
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
      if (req.method === 'GET' && url.pathname === '/api/config') return send(200, { token, demo, configured, modelName: demo ? 'Scripted demo' : modelName ?? 'Not configured', demoInput });
      if (req.method === 'GET' && url.pathname === '/api/tasks') return send(200, await call('list_tasks'));
      const match = /^\/api\/tasks\/([a-f0-9-]{36})(?:\/(progress|cancel))?$/.exec(url.pathname);
      if (req.method === 'GET' && match && match[2] !== 'cancel') return send(200, { ...await call(match[2] === 'progress' ? 'get_task_progress' : 'get_task_result', { taskId: match[1] }), execution: { demo, modelName: demo ? 'scripted-fixture' : modelName } });
      if (req.method === 'POST') {
        if (req.headers['x-session-token'] !== token) return send(403, { error: 'Session token required; reload this page' });
        if (match?.[2] === 'cancel') return send(200, await call('cancel_task', { taskId: match[1] }));
        if (url.pathname === '/api/tasks') {
          if (!configured) return send(503, { error: 'Configure MODEL_BASE_URL and MODEL_NAME in .env and restart, or run npm run dashboard:demo.' });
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
          return send(202, await call('submit_task', input));
        }
      }
      return send(404, { error: 'Not found' });
    } catch (error) { if (!res.headersSent) send(error.status || 500, { error: error.status ? error.message : 'Local server operation failed' }); }
  });
  server.requestTimeout = 15000; server.headersTimeout = 10000;
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  } catch (error) { await client.close(); await mcp.close(); throw error; }
  origin = publicOrigin || `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${server.address().port}`;
  return { origin, close: async () => {
    const { tasks } = await call('list_tasks');
    for (const task of tasks.filter(t => t.status === 'running')) await call('cancel_task', { taskId: task.taskId });
    await mcp.drain();
    await client.close(); await mcp.close();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const demo = process.argv.includes('--demo');
    const provider = process.env.MODEL_PROVIDER || (process.env.MODEL_BASE_URL?.includes('11434') ? 'ollama' : 'compatible');
    const model = !demo && process.env.MODEL_BASE_URL && process.env.MODEL_NAME
      ? new ChatModel({
        baseUrl: process.env.MODEL_BASE_URL,
        model: process.env.MODEL_NAME,
        apiKey: process.env.MODEL_API_KEY,
        provider,
        structuredOutput: provider === 'ollama',
        strictStructuredOutput: provider === 'ollama',
        timeoutMs: Number(process.env.MODEL_TIMEOUT_MS || (provider === 'ollama' ? 300000 : 30000)),
        requestOptions: provider === 'ollama' ? { num_ctx: Number(process.env.OLLAMA_NUM_CTX || 8192) } : {},
      }) : undefined;
    const app = await createDashboard({ demo, model, modelName: process.env.MODEL_NAME,
      store: new JobStore(process.env.DASHBOARD_DATA_DIR || fileURLToPath(new URL(`../.data/dashboard-${demo ? 'demo' : 'live'}`, import.meta.url))),
      tools: new ResearchTools({ allowedHosts: (process.env.RESEARCH_ALLOWED_HOSTS ?? '').split(',') }),
      port: Number(process.env.PORT || 4310),
      host: process.env.DASHBOARD_HOST || '127.0.0.1',
      publicOrigin: process.env.DASHBOARD_PUBLIC_ORIGIN,
    });
    console.log(`Chain of Command: ${app.origin} (${demo ? 'offline demo' : model ? 'live model' : 'model not configured'})`);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await app.close(); process.exit(0); });
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
