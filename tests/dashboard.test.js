import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createDashboard } from '../src/dashboard.js';
import { demoInput } from '../src/demo-model.js';

async function setup(t, options = {}) {
  const app = await createDashboard(options); t.after(() => app.close());
  const config = await (await fetch(`${app.origin}/api/config`)).json();
  const post = (path, body, token = config.token) => fetch(app.origin + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session-Token': token }, body: JSON.stringify(body) });
  return { ...app, config, post };
}
async function finished(origin, id) {
  for (let i = 0; i < 100; i++) {
    const result = await (await fetch(`${origin}/api/tasks/${id}`)).json();
    if (result.status !== 'running') return result;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Task did not finish');
}

test('dashboard serves the root UI and static assets, submits demo tasks and returns audited results', async t => {
  const app = await setup(t, { demo: true });
  const page = await fetch(`${app.origin}/`);
  assert.equal(page.status, 200); assert.match(await page.text(), /Set the task/);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal((await fetch(`${app.origin}/index.html`)).status, 200);
  assert.equal((await fetch(app.origin + '/app.js')).status, 200);
  assert.equal((await fetch(app.origin + '/style.css')).status, 200);
  assert.equal(app.config.demo, true);
  for (let i = 0; i < 2; i++) {
    const response = await app.post('/api/tasks', demoInput); assert.equal(response.status, 202);
    const { taskId } = await response.json(); const result = await finished(app.origin, taskId);
    assert.equal(result.status, 'completed'); assert.match(result.answer, /20 users/);
    assert.equal(result.reviews.length, 2, 'Each demo run must start with a fresh fixture');
    const progress = await (await fetch(`${app.origin}/api/tasks/${taskId}/progress`)).json();
    assert.equal(progress.status, 'completed');
  }
  const history = await (await fetch(app.origin + '/api/tasks')).json(); assert.equal(history.tasks.length, 2);
});

test('dashboard rejects foreign origins, missing session token and arbitrary demo prompts', async t => {
  const app = await setup(t, { demo: true });
  assert.equal((await app.post('/api/tasks', demoInput, '')).status, 403);
  assert.equal((await fetch(app.origin + '/api/tasks', { headers: { Origin: 'https://untrusted.example' } })).status, 403);
  const hostStatus = await new Promise((resolve, reject) => {
    const req = request(app.origin + '/api/config', { headers: { Host: 'attacker.example' } }, response => { response.resume(); resolve(response.statusCode); });
    req.on('error', reject); req.end();
  });
  assert.equal(hostStatus, 403);
  assert.equal((await app.post('/api/tasks', { ...demoInput, prompt: 'Arbitrary question' })).status, 400);
  assert.equal((await fetch(app.origin + '/.env')).status, 404);
});

test('unconfigured dashboard does not attempt model calls', async t => {
  const app = await setup(t);
  assert.equal(app.config.configured, false);
  assert.equal((await app.post('/api/tasks', demoInput)).status, 503);
});

test('dashboard cancellation terminates a running provider request', async t => {
  const app = await setup(t, { model: { complete: () => new Promise(() => {}) }, modelName: 'test' });
  const { taskId } = await (await app.post('/api/tasks', demoInput)).json();
  const cancelled = await app.post(`/api/tasks/${taskId}/cancel`); assert.equal(cancelled.status, 200);
  const result = await finished(app.origin, taskId); assert.equal(result.status, 'limited');
});
