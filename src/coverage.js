// Coverage is a reviewer assessment backed by accepted claims, not proof of correctness.
export function assessCoverage(criteria, checks, eligibleClaimIds, allClaimIds) {
  const seen = new Set();
  for (const check of checks) {
    if (check.index >= criteria.length || seen.has(check.index)) throw new Error('Invalid or duplicate criterion index');
    if (check.claimIds.some(id => !allClaimIds.has(id))) throw new Error('Unknown claim in criterion assessment');
    seen.add(check.index);
  }
  return criteria.map((criterion, index) => {
    const check = checks.find(c => c.index === index);
    const covered = check?.addressed && check.claimIds.length > 0 && check.claimIds.every(id => eligibleClaimIds.has(id));
    return { index, criterion, status: !check ? 'not_assessed' : covered ? 'covered' : 'incomplete', claimIds: check?.claimIds ?? [], reason: check?.reason ?? 'Reviewer did not assess this criterion.' };
  });
}
