import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname, basename, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { JobStore } from '../src/store.js';
import { evaluate, summarize } from '../src/evaluation.js';
import { DemoModel, demoInput } from '../src/demo-model.js';
import { EvidenceGraph } from '../src/graph.js';

function workspace(t) {
  const root = resolve(tmpdir()), dir = mkdtempSync(join(root, 'coc-test-'));
  t.after(() => {
    assert.equal(dirname(resolve(dir)), root); assert.ok(basename(dir).startsWith('coc-test-'));
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('atomic task snapshots survive restart; running jobs become interrupted', t => {
  const directory = workspace(t), store = new JobStore(directory);
  const done = { id: randomUUID(), status: 'completed', createdAt: new Date().toISOString(), progress: [], result: { answer: 'Done', reviews: [{ round: 0 }] } };
  const running = { id: randomUUID(), status: 'running', createdAt: new Date().toISOString(), progress: [{ stage: 'specialist_completed', finding: { summary: 'Partial evidence' } }] };
  store.save(done); store.save(running);
  const records = new JobStore(directory).load();
  assert.deepEqual(records.find(r => r.id === done.id).result, done.result);
  const interrupted = records.find(r => r.id === running.id);
  assert.equal(interrupted.status, 'interrupted'); assert.equal(interrupted.result.events.length, 1);
  assert.equal(JSON.parse(readFileSync(store.path(running.id), 'utf8')).status, 'interrupted');
  assert.ok(!existsSync(`${store.path(done.id)}.tmp`));
});

test('storage rejects path traversal and enforces retention', t => {
  const store = new JobStore(workspace(t), { maxRecords: 2 });
  assert.throws(() => store.path('../outside'), /Invalid/);
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  ids.forEach((id, i) => store.save({ id, status: 'completed', createdAt: `2026-01-0${i + 1}`, progress: [], result: {} }));
  assert.deepEqual(store.load().map(r => r.id), ids.slice(1));
  assert.ok(!existsSync(store.path(ids[0])));
});

test('replacement invalidates already-reviewed descendants before re-review', () => {
  const graph = new EvidenceGraph([{ id: 's', text: 'Evidence' }]);
  const claim = { id: 'fact', text: 'Evidence', evidence: [{ sourceId: 's', quote: 'Evidence' }], assumptions: [], dependsOn: [] };
  graph.replace('root', { claims: [claim] });
  graph.replace('child', { claims: [{ ...claim, dependsOn: ['root:fact'] }] });
  graph.review(graph.snapshot().map(c => ({ claimId: c.id, supported: true, reason: 'OK' })));
  graph.replace('root', { claims: [claim] });
  assert.equal(graph.claims.get('child:fact').status, 'unreviewed');
});

test('evaluation separates blind answers from variants and never sends reference answers to models', async t => {
  const outputDirectory = join(workspace(t), 'evaluation');
  const manifest = await evaluate({
    cases: [{ id: 'pilot', ...demoInput, reference: 'GRADING_SECRET', rubric: ['HIDDEN_RUBRIC'] }], outputDirectory, demo: true,
    modelFactory: () => {
      const fixture = new DemoModel();
      return { complete: req => {
        assert.doesNotMatch(JSON.stringify(req.context), /GRADING_SECRET|HIDDEN_RUBRIC/);
        return fixture.complete(req);
      } };
    },
  });
  assert.equal(manifest.runs.length, 4);
  const blind = JSON.parse(readFileSync(join(outputDirectory, 'blind.json'), 'utf8'));
  assert.equal(blind.answers.length, 4);
  for (const answer of blind.answers) {
    assert.deepEqual(Object.keys(answer).sort(), ['answer', 'answerId', 'caseId']);
    assert.doesNotMatch(answer.answer, /size:fact|duration:fact/);
  }
  const summary = summarize(manifest);
  assert.ok(summary.variants.every(v => v.correctness === null && v.graded === 0));
  assert.equal(summary.pairedTeamVsBaseline.cases, 0);
  assert.equal(summary.pairedTeamVsBaseline.meanCorrectnessDelta, null);
  const grades = manifest.runs.map(r => ({ answerId: r.answerId, correctness: 4, completeness: 3, unsupportedAssertions: 1, totalAssertions: 4 }));
  const scored = summarize(manifest, grades);
  assert.ok(scored.variants.every(v => v.correctness === 4 && v.unsupportedAssertionRate === 0.25));
  assert.equal(scored.pairedTeamVsBaseline.cases, 1);
  assert.equal(scored.pairedTeamVsBaseline.correctnessTies, 1);
  const team = manifest.runs.find(r => r.variant === 'team');
  const onlyTeam = grades.filter(g => g.answerId === team.answerId);
  assert.equal(summarize(manifest, onlyTeam).pairedTeamVsBaseline.cases, 0);
  const higherTeam = grades.map(g => g.answerId === team.answerId ? { ...g, correctness: 5 } : g);
  assert.equal(summarize(manifest, higherTeam).pairedTeamVsBaseline.meanCorrectnessDelta, 1);
  assert.throws(() => summarize(manifest, [...grades, grades[0]]), /duplicate/);
  assert.throws(() => summarize(manifest, [{ ...grades[0], answerId: 'unknown' }]), /Unknown/);
  assert.throws(() => summarize(manifest, [{ ...grades[0], unsupportedAssertions: 5 }]), /Unsupported/);
  await assert.rejects(() => evaluate({ cases: [{ id: 'pilot', ...demoInput }], outputDirectory, modelFactory: () => new DemoModel() }), /EEXIST/);
});
