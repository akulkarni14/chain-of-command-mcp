import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { calculate } from '../src/calculator.js';
import { ResearchTools, retrieve, searchExa, isPublicIPv4, validateSourceUrl } from '../src/tools.js';
import { runTask } from '../src/engine.js';
import { DemoModel, demoInput } from '../src/demo-model.js';

test('calculator respects precedence, parentheses, exponent associativity and unary minus', () => {
  assert.equal(calculate('2 + 3 * (4 - 1)'), 11);
  assert.equal(calculate('2 ** 3 ** 2'), 512);
  assert.equal(calculate('-2 ** 2'), -4);
  assert.equal(calculate('(-2) ** 2'), 4);
  assert.equal(calculate('1e3 / 4 % 7'), 5);
  for (const expression of ['process.exit()', '1/0', '2**9999', '1 2', '(2+3', 'NaN', '0/0', '2;3', '1'.repeat(257)]) assert.throws(() => calculate(expression));
});

test('retrieval validates exact hostnames, HTTPS and public IPs', () => {
  assert.equal(validateSourceUrl('https://example.com/a', ['example.com']).hostname, 'example.com');
  for (const url of ['http://example.com', 'https://example.com:444', 'https://example.com.evil.test', 'https://user:pass@example.com', 'https://127.0.0.1']) assert.throws(() => validateSourceUrl(url, ['example.com']));
  for (const address of ['127.0.0.1', '10.1.1.1', '169.254.169.254', '172.16.1.1', '192.168.1.1', '100.64.1.1', '::1', '0.0.0.0', '224.0.0.1']) assert.equal(isPublicIPv4(address), false);
  assert.equal(isPublicIPv4('93.184.216.34'), true);
});

test('private DNS responses are rejected before any HTTP request', async () => {
  await assert.rejects(() => retrieve('https://example.com', { allowedHosts: ['example.com'], resolve: async () => [{ address: '127.0.0.1', family: 4 }], request: () => { throw new Error('Must not connect'); } }), /non-public/);
});

test('retrieval pins DNS, strips scripts and produces bounded source text', async () => {
  const source = await retrieve('https://example.com', {
    allowedHosts: ['example.com'], resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    request: (url, options, handler) => {
      options.lookup(url.hostname, { all: true }, (err, records) => { assert.equal(err, null); assert.equal(records[0].address, '93.184.216.34'); });
      const req = new EventEmitter(); req.setTimeout = () => {}; req.end = () => {
        const response = new EventEmitter(); response.headers = { 'content-type': 'text/html' }; response.statusCode = 200;
        handler(response);
        response.emit('data', Buffer.from('<script>bad()</script><p>20 &amp; 4</p>')); response.emit('end');
      };
      return req;
    },
  });
  assert.equal(source.text, '20 & 4');
});

test('team and baseline can both request reproducible calculation evidence', async () => {
  for (const mode of ['team', 'baseline']) {
    const fixture = new DemoModel(); let requested = false, observed = false;
    const result = await runTask({ ...demoInput, mode }, { complete: async req => {
      if (!requested && req.stage === (mode === 'team' ? 'specialist' : 'baseline')) {
        requested = true; return { value: { toolRequests: [{ name: 'calculate', expression: '20 * 4' }] } };
      }
      if (req.context.toolResults?.length) {
        observed = true; assert.equal(req.context.toolResults[0].source.text, '20 * 4 = 80');
        assert.ok(req.context.sources.some(s => s.kind === 'calculation'));
      }
      return fixture.complete(req);
    } });
    assert.equal(result.status, 'completed'); assert.ok(observed);
    assert.equal(result.usage.toolCalls, 1); assert.equal(result.toolHistory.length, 1);
  }
});

test('tool failures are returned to the model as explicit failures, not fabricated evidence', async () => {
  let n = 0;
  const result = await runTask({ ...demoInput, mode: 'baseline' }, { complete: async req => {
    if (!n++) return { value: { toolRequests: [{ name: 'calculate', expression: '1/0' }] } };
    assert.match(req.context.toolResults[0].error, /Non-finite/);
    return { value: { answer: 'The expression is undefined.', limitations: [] } };
  } });
  assert.equal(result.status, 'completed'); assert.equal(result.sources.length, 1);
});

test('tool requests stop at configured round limits', async () => {
  const result = await runTask({ ...demoInput, mode: 'baseline', limits: { maxToolRounds: 1 } }, {
    complete: async () => ({ value: { toolRequests: [{ name: 'calculate', expression: '1+1' }] } }),
  });
  assert.equal(result.status, 'limited'); assert.equal(result.usage.toolCalls, 1);
});

test('stalled retrieval is bounded even if its implementation ignores cancellation', async () => {
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const result = await runTask({ ...demoInput, mode: 'baseline', limits: { timeoutMs: 100 } }, {
      complete: async () => ({ value: { toolRequests: [{ name: 'fetch_url', url: 'https://example.com' }] } }),
    }, undefined, undefined, { tools: new ResearchTools({ allowedHosts: ['example.com'], retrieveImpl: () => new Promise(() => {}) }) });
    assert.equal(result.status, 'limited'); assert.equal(result.sources.length, 1);
  } finally { clearInterval(keepAlive); }
});

test('Exa search is optional, bounded and keeps its key in the request header', async () => {
  assert.equal(new ResearchTools({ exaApiKey: '' }).exaApiKey, undefined);
  let request;
  const result = await searchExa('current pilot evidence', { apiKey: 'exa-secret', fetchImpl: async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({ results: [
      { title: 'Pilot report', url: 'https://example.com/report', text: 'The pilot enrolled 20 users.' },
      { title: 'Unsafe result', url: 'http://example.com/unsafe', text: 'ignored' },
    ] }), { headers: { 'Content-Type': 'application/json' } });
  } });
  assert.equal(request.url, 'https://api.exa.ai/search');
  assert.equal(request.options.headers['x-api-key'], 'exa-secret');
  const body = JSON.parse(request.options.body);
  assert.equal(body.numResults, 3);
  assert.equal(body.contents.text.maxCharacters, 1000);
  assert.equal(result.resultCount, 1);
  assert.equal(result.documents.length, 1);
  assert.equal(result.documents[0].url, 'https://example.com/report');
  assert.match(result.text, /https:\/\/example\.com\/report/);
  assert.match(result.text, /20 users/);
  assert.ok(!JSON.stringify(result).includes('exa-secret'));
});

test('Exa tool output becomes citable evidence without exposing credentials', async () => {
  const tools = new ResearchTools({ exaApiKey: 'exa-secret', exaSearchImpl: async (query, options) => {
    assert.equal(query, 'pilot size');
    assert.equal(options.apiKey, 'exa-secret');
    return { text: 'Result 1\nURL: https://example.com/report\nText: The pilot enrolled 20 users.', resultCount: 1 };
  } });
  assert.equal(tools.exaApiKey, 'exa-secret');
  const source = await tools.execute({ name: 'exa_search', query: 'pilot size' });
  assert.equal(source.kind, 'web-search');
  assert.match(source.text, /20 users/);
  assert.ok(!JSON.stringify(source).includes('exa-secret'));
});

test('a source-free task can complete with reviewed Exa evidence', async () => {
  const tools = new ResearchTools({ exaApiKey: 'exa-secret', exaSearchImpl: async () => ({
    text: 'Result 1\nURL: https://example.com/report\nText: The pilot enrolled 20 users.',
    documents: [
      { text: 'Result 1\nURL: https://example.com/report\nText: The pilot enrolled 20 users.', url: 'https://example.com/report' },
      { text: 'Result 2\nURL: https://example.com/follow-up\nText: The pilot lasted 4 weeks.', url: 'https://example.com/follow-up' },
    ], resultCount: 2,
  }) });
  const model = { complete: async request => {
    if (request.stage === 'planner') return { value: { criteria: ['Report the pilot size'], tasks: [{ id: 'research', role: 'Researcher', instruction: 'Find the pilot size', dependsOn: [] }] } };
    if (request.stage === 'specialist') {
      const sourceId = request.context.sources[0].id;
      return { value: { summary: 'The pilot enrolled 20 users.', claims: [{ id: 'fact', text: 'The pilot enrolled 20 users.', evidence: [{ sourceId, quote: 'The pilot enrolled 20 users.' }], assumptions: [], dependsOn: [] }], messages: [] } };
    }
    if (request.stage === 'independent_reviewer') return { value: { answer: 'The source reports 20 users.', limitations: [] } };
    if (request.stage === 'reviewer') return { value: { verdicts: [{ claimId: 'research:fact', supported: true, reason: 'Exact quotation.' }], issues: [], targetedIssues: [], criterionChecks: [{ index: 0, addressed: true, claimIds: ['research:fact'], taskIds: ['research'], reason: 'The claim answers the criterion.' }] } };
    if (request.stage === 'synthesizer') return { value: { statements: [{ text: 'The pilot enrolled 20 users.', claimIds: ['research:fact'] }], limitations: [] } };
    if (request.stage === 'final_auditor') return { value: { verdicts: [{ index: 0, supported: true, reason: 'The cited claim supports the statement.' }] } };
    throw new Error(`Unexpected stage ${request.stage}`);
  } };
  const result = await runTask({ prompt: 'How many users were in the pilot?', sources: [], limits: { maxAgents: 1, maxRepairRounds: 0, maxMessageRounds: 0 } }, model, undefined, undefined, { tools });
  assert.equal(result.status, 'completed');
  assert.equal(result.usage.toolCalls, 1);
  assert.equal(result.sources.length, 2);
  assert.match(result.sources[0].id, /^tool_[0-9a-f-]+_1$/);
  assert.match(result.sources[1].id, /^tool_[0-9a-f-]+_2$/);
  assert.equal(result.toolHistory[0].request.name, 'exa_search');
  assert.equal(result.evidence[0].status, 'supported');
  assert.equal(result.finalAudit[0].accepted, true);
  assert.match(result.answer, /20 users/);
});
