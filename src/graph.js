export function validatePlan(plan, maxAgents) {
  if (plan.tasks.length > maxAgents) throw new Error('Plan exceeds specialist limit');
  const ids = new Set(plan.tasks.map(t => t.id));
  if (ids.size !== plan.tasks.length) throw new Error('Duplicate task IDs');
  const done = new Set();
  while (done.size < ids.size) {
    const ready = plan.tasks.filter(t => !done.has(t.id) && t.dependsOn.every(d => done.has(d)));
    if (!ready.length) throw new Error('Plan has cyclic or unknown dependencies');
    ready.forEach(t => done.add(t.id));
  }
}

export class EvidenceGraph {
  constructor(sources) {
    this.sources = new Map(sources.map(s => [s.id, s]));
    this.claims = new Map();
  }
  replace(taskId, finding) {
    const claims = finding.claims.map(c => ({ ...c, id: `${taskId}:${c.id}`, taskId, status: 'unreviewed', checks: [] }));
    if (new Set(claims.map(c => c.id)).size !== claims.length) throw new Error('Duplicate claim IDs');
    // Invalidate descendants immediately, including partial runs that fail before review.
    const invalidated = new Set([...this.claims.values()].filter(c => c.taskId === taskId).map(c => c.id));
    let changed;
    do {
      changed = false;
      for (const claim of this.claims.values()) if (!invalidated.has(claim.id) && claim.dependsOn.some(id => invalidated.has(id))) {
        invalidated.add(claim.id); claim.status = 'unreviewed'; claim.checks = ['Dependency was revised; review required']; changed = true;
      }
    } while (changed);
    for (const [id, claim] of this.claims) if (claim.taskId === taskId) this.claims.delete(id);
    for (const claim of claims) this.claims.set(claim.id, claim);
  }
  checkStructure() {
    const visiting = new Set(), visited = new Set();
    const visit = id => {
      if (visiting.has(id)) throw new Error('Cyclic claim dependencies');
      if (visited.has(id)) return;
      visiting.add(id);
      for (const dependency of this.claims.get(id).dependsOn) {
        if (!this.claims.has(dependency)) throw new Error(`Unknown claim dependency: ${dependency}`);
        visit(dependency);
      }
      visiting.delete(id); visited.add(id);
    };
    for (const id of this.claims.keys()) visit(id);
  }
  review(verdicts) {
    const seen = new Set();
    for (const verdict of verdicts) {
      if (!this.claims.has(verdict.claimId) || seen.has(verdict.claimId)) throw new Error('Invalid or duplicate review claim ID');
      seen.add(verdict.claimId);
    }
    const byId = new Map(verdicts.map(v => [v.claimId, v]));
    for (const claim of this.claims.values()) {
      const verdict = byId.get(claim.id);
      const exactEvidence = claim.evidence.length > 0 && claim.evidence.every(e => this.sources.get(e.sourceId)?.text.includes(e.quote));
      claim.checks = [verdict?.reason ?? 'Reviewer omitted this claim'];
      if (!exactEvidence) claim.checks.push('Missing source or quotation not found in supplied source');
      if (claim.assumptions.length) claim.checks.push('Depends on stated assumptions');
      claim.status = exactEvidence && verdict?.supported && !claim.assumptions.length ? 'supported' : 'unresolved';
    }
    let changed;
    do {
      changed = false;
      for (const claim of this.claims.values()) {
        if (claim.status === 'supported' && claim.dependsOn.some(id => this.claims.get(id)?.status !== 'supported')) {
          claim.status = 'unresolved'; claim.checks.push('Depends on an unresolved claim'); changed = true;
        }
      }
    } while (changed);
  }
  affectedTasks() {
    return new Set([...this.claims.values()].filter(c => c.status !== 'supported').map(c => c.taskId));
  }
  snapshot() { return [...this.claims.values()].map(c => structuredClone(c)); }
}
