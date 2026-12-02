import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { randomUUID } from 'node:crypto';
import { calculate } from './calculator.js';

export function isPublicIPv4(address) {
  if (isIP(address) !== 4) return false;
  const [a, b, c] = address.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
}
export function validateSourceUrl(raw, allowedHosts) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || isIP(url.hostname))
    throw new Error('Retrieval requires an HTTPS hostname on port 443 without credentials');
  if (!allowedHosts.includes(url.hostname)) throw new Error('Source host is not in RESEARCH_ALLOWED_HOSTS');
  return url;
}

export async function retrieve(raw, { allowedHosts, signal, resolve = lookup, request = https.request }) {
  const url = validateSourceUrl(raw, allowedHosts);
  const records = await resolve(url.hostname, { all: true, family: 4 });
  signal?.throwIfAborted();
  if (!records.length || records.some(r => !isPublicIPv4(r.address))) throw new Error('Source hostname resolved to a non-public address');
  // Pin the checked DNS result to the connection, preventing a second lookup/rebinding.
  return new Promise((resolveResult, reject) => {
    const req = request(url, {
      signal, agent: false, maxHeaderSize: 16384,
      headers: { Accept: 'text/plain,text/html,application/json', 'Accept-Encoding': 'identity', 'User-Agent': 'ChainOfCommand/0.2' },
      lookup: (_hostname, options, callback) => options.all ? callback(null, records) : callback(null, records[0].address, 4),
    }, response => {
      const type = String(response.headers['content-type'] ?? '').toLowerCase();
      if (response.statusCode !== 200 || !/^(text\/plain|text\/html|application\/json)(;|$)/.test(type)) {
        response.destroy(); reject(new Error('Source must return HTTP 200 with text, HTML or JSON; redirects are not followed')); return;
      }
      let size = 0; const chunks = [];
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 512000) { response.destroy(new Error('Source exceeds 512 KB')); return; }
        chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        let text = Buffer.concat(chunks).toString('utf8');
        if (type.startsWith('text/html')) text = text
          .replace(/<!--[\s\S]*?-->/g, ' ')
          .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
          .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
          .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/g, "'");
        const normalized = text.replace(/\s+/g, ' ').trim();
        if (!normalized) { reject(new Error('Source contains no readable text')); return; }
        resolveResult({ text: normalized.slice(0, 30000), truncated: normalized.length > 30000, url: url.href });
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('Source request timed out')));
    req.end();
  });
}

export class ResearchTools {
  constructor({ allowedHosts = [], retrieveImpl = retrieve } = {}) {
    this.allowedHosts = allowedHosts.map(h => h.trim().toLowerCase()).filter(Boolean);
    this.retrieve = retrieveImpl;
  }
  catalog() {
    return [
      { name: 'calculate', input: { expression: 'Arithmetic using numbers, parentheses, + - * / % **' }, note: 'IEEE-754 arithmetic. Verify units and source inputs separately.' },
      ...(this.allowedHosts.length ? [{ name: 'fetch_url', input: { url: 'https URL' }, allowedHosts: this.allowedHosts }] : []),
    ];
  }
  async execute(request, signal) {
    signal?.throwIfAborted();
    const id = `tool_${randomUUID()}`;
    if (request.name === 'calculate') {
      const value = calculate(request.expression);
      return { id, kind: 'calculation', text: `${request.expression} = ${value}`, expression: request.expression, value };
    }
    if (request.name !== 'fetch_url') throw new Error('Unknown research tool');
    validateSourceUrl(request.url, this.allowedHosts);
    const result = await this.retrieve(request.url, { allowedHosts: this.allowedHosts, signal });
    if (typeof result.text !== 'string' || !result.text.trim()) throw new Error('Source contains no readable text');
    return { ...result, text: result.text.slice(0, 30000), id, kind: 'retrieved', retrievedAt: new Date().toISOString() };
  }
}
