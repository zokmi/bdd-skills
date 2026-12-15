import { environment, fixture } from './receipt-validators.mjs';
import { checkReviewResult, scopeItems } from './review-check.mjs';
import { approvedRepoKey } from './parallel-plan.mjs';
import { timestamp } from './run-insights.mjs';

const filled = s => typeof s === 'string' && s.trim().length > 0;
const own = (obj, key) => obj && Object.hasOwn(obj, key) && obj[key];

// The plan and live checkout have already been checked by loadRun. A receipt
// cannot substitute another checkout or assert its own expected revision.
export function scopeChecker(plan, reviews, entries) {
  const scopes = new Map(), keys = new Map();
  for (const group of plan.groups) {
    if (!keys.has(group.repo)) keys.set(group.repo, approvedRepoKey(group.repo));
    const repo = keys.get(group.repo);
    let scope = scopes.get(repo);
    if (!scope) scopes.set(repo, scope = { items: [], agents: new Set(), checked: new Map() });
    for (const id of scopeItems(group)) scope.items.push(id);
    const agent = entries.get(group.groupId)?.assignment.agent;
    if (agent) scope.agents.add(agent.trim().toLowerCase());
  }
  return (group, observation) => {
    if (!filled(observation.reviewId) || Array.isArray(reviews)) return false;
    const receipt = own(reviews, observation.reviewId);
    const repo = keys.get(group.repo);
    const { items, agents, checked } = scopes.get(repo);
    if (receipt?.verdict !== 'PASS' || receipt.attempt !== observation.reviewAttempt ||
        !filled(receipt.reviewer) || agents.has(receipt.reviewer.trim().toLowerCase())) return false;
    if (!checked.has(receipt)) {
      checked.set(receipt, checkReviewResult(receipt, repo, {
        runId: plan.runId, gate: 'execution-scope', attempt: observation.reviewAttempt,
        subjectSha256: plan.reference.sha256, revision: group.revision, items,
      }).eligibleToProceed);
    }
    return checked.get(receipt);
  };
}

function serviceReady(row, a, observation) {
  const config = own(observation.serviceConfigs, row.resourceId);
  return row.healthCheck === 'passed' && row.version === a.target.serviceVersion &&
    config === row.configSha256 && [a.environment.apiUrl, a.environment.uiUrl,
      own(observation.serviceEndpoints, row.resourceId)].includes(row.endpoint);
}

function fixtureReady(row, receipt, a, observation, resource) {
  const required = own(observation.requiredStates, row.resourceId);
  return filled(required) && row.requiredState === required && row.actualState === required &&
    row.tenantVerified && row.roleVerified && receipt.tenant === observation.tenant &&
    receipt.role === a.account.role && receipt.firstItemId === (a.scenarios[0] ?? a.engineeringChecks[0]).id &&
    (resource.access !== 'shared-read' || row.reusable);
}

// Derive only service/data readiness. Authorization, dependency, stage,
// route and other resource checks still run in the normal scheduler.
export function prepareResources(snapshot, observation, entry) {
  const a = entry.assignment;
  const resources = new Map(a.resources.map(r => [r.id, r]));
  const ready = new Set((observation.readyResources ?? []).filter(id =>
    !['service', 'data'].includes(resources.get(id)?.type)));
  const missing = new Map();
  for (const [type, receipt, validate, field] of [
    ['service', observation.environmentResult, environment, 'services'],
    ['data', observation.fixtureResult, fixture, 'fixtures'],
  ]) {
    if (!a.resources.some(r => r.type === type)) continue;
    let issue;
    if (!receipt) issue = 'missing';
    else if (!validate(receipt)) issue = 'invalid';
    else if (receipt.runId !== a.runId || receipt.groupId !== a.groupId ||
        receipt.attempt !== a.attempt || receipt.assignmentSha256 !== entry.hash) issue = 'binding';
    else {
      const observed = timestamp(receipt.observedAt), expires = timestamp(receipt.validUntil);
      if (!(observed <= snapshot.observed && Date.now() < expires)) issue = 'expired';
      else {
        const seen = new Set();
        for (const row of receipt[field]) {
          const r = resources.get(row.resourceId);
          if (r?.type !== type || seen.has(row.resourceId) || r.owner !== row.owner) {
            issue = 'identity';
            break;
          }
          seen.add(r.id);
          if (row.status !== 'ready') missing.set(r.id, row.status);
          else if (type === 'service' ? serviceReady(row, a, observation) : fixtureReady(row, receipt, a, observation, r)) {
            ready.add(r.id);
          } else missing.set(r.id, 'mismatch');
        }
        if (!issue) snapshot.expires = Math.min(snapshot.expires, expires);
      }
    }
    for (const r of a.resources) {
      if (r.type !== type) continue;
      if (issue) ready.delete(r.id);
      if (!ready.has(r.id)) missing.set(r.id, issue ?? missing.get(r.id) ?? 'missing');
    }
  }
  observation.readyResources = [...ready];
  return missing;
}
