import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { calculate } from '../src/calculator.js';
import { ResearchTools, retrieve, isPublicIPv4, validateSourceUrl } from '../src/tools.js';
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
