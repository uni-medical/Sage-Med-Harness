// LOCKED: false
// LOCKED: false
// Plugin identity is a literal (no JSON import): the installed package exposes no
// shared package.json with a named `name` export, and a bare JSON `name` import
// aborted module activation before any service could be provided.

export const name = 'agvf-citation-gate';
export const inject = [];

const ROLE_POLICY_GRAPH = 'policy-graph';
const ROLE_RETRIEVAL = 'retrieval';
const ROLE_GAP_ANALYSIS = 'gap-analysis';
const ROLE_SYNTHESIS = 'synthesis';
const ROLE_CRITIC = 'critic';

const KNOWN_ROLES = new Set([
  ROLE_POLICY_GRAPH,
  ROLE_RETRIEVAL,
  ROLE_GAP_ANALYSIS,
  ROLE_SYNTHESIS,
  ROLE_CRITIC,
]);

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function violation(code, detail) {
  return { code, detail };
}

/**
 * Build an index of verified facts keyed by fact id.
 * A fact is admissible only if it has a non-empty id and a non-empty sourceLocator.
 */
export function indexVerifiedFacts(verifiedFacts) {
  const index = new Map();
  if (!Array.isArray(verifiedFacts)) {
    return index;
  }
  for (const fact of verifiedFacts) {
    if (!fact || typeof fact !== 'object') continue;
    if (!isNonEmptyString(fact.id)) continue;
    if (!isNonEmptyString(fact.sourceLocator)) continue;
    index.set(fact.id, fact);
  }
  return index;
}

/**
 * Deterministic citation-grounding predicate (paper Def. 3.3, Lemma 3.4).
 * An assertion is citation-grounded iff it has a non-empty citation list and
 * every cited id resolves to a verified fact carrying a source locator.
 */
export function isCitationGrounded(assertion, verifiedFacts) {
  if (!assertion || typeof assertion !== 'object') return false;
  const citations = assertion.citations;
  if (!Array.isArray(citations) || citations.length === 0) return false;
  const index = indexVerifiedFacts(verifiedFacts);
  for (const citedId of citations) {
    if (!isNonEmptyString(citedId)) return false;
    if (!index.has(citedId)) return false;
  }
  return true;
}

/**
 * Gated synthesis filter G: drop ungrounded assertions before the draft forms.
 * Returns accepted assertions annotated with resolved citation facts, plus rejects.
 */
export function gateDraft(assertions, verifiedFacts) {
  const accepted = [];
  const rejected = [];
  if (!Array.isArray(assertions)) {
    return { accepted, rejected };
  }
  const index = indexVerifiedFacts(verifiedFacts);
  for (const assertion of assertions) {
    if (!assertion || typeof assertion !== 'object') {
      rejected.push({ assertion, reason: 'not-an-object' });
      continue;
    }
    const citations = assertion.citations;
    if (!Array.isArray(citations) || citations.length === 0) {
      rejected.push({ assertion, reason: 'no-citations' });
      continue;
    }
    const resolved = [];
    let ok = true;
    for (const citedId of citations) {
      if (!isNonEmptyString(citedId) || !index.has(citedId)) {
        ok = false;
        break;
      }
      resolved.push(index.get(citedId));
    }
    if (!ok) {
      rejected.push({ assertion, reason: 'unresolved-citation' });
      continue;
    }
    accepted.push({ assertion, citedFacts: resolved });
  }
  return { accepted, rejected };
}

/**
 * Count citation-grounding violations in a draft (paper C_cite).
 */
export function countCitationViolations(assertions, verifiedFacts) {
  if (!Array.isArray(assertions)) return 0;
  let count = 0;
  for (const assertion of assertions) {
    if (!isCitationGrounded(assertion, verifiedFacts)) count += 1;
  }
  return count;
}

function collectLeafIds(policyGraph) {
  const leaves = new Set();
  if (!policyGraph || typeof policyGraph !== 'object') return leaves;
  const nodes = Array.isArray(policyGraph.nodes) ? policyGraph.nodes : [];
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    if (node.kind === 'leaf' && isNonEmptyString(node.id)) {
      leaves.add(node.id);
    }
  }
  return leaves;
}

function detectCycle(policyGraph) {
  if (!policyGraph || typeof policyGraph !== 'object') return false;
  const nodes = Array.isArray(policyGraph.nodes) ? policyGraph.nodes : [];
  const adjacency = new Map();
  for (const node of nodes) {
    if (!node || typeof node !== 'object' || !isNonEmptyString(node.id)) continue;
    const children = Array.isArray(node.children) ? node.children.filter(isNonEmptyString) : [];
    adjacency.set(node.id, children);
  }
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map();
  for (const id of adjacency.keys()) color.set(id, WHITE);
  const visit = (id) => {
    const state = color.get(id);
    if (state === GRAY) return true;
    if (state === BLACK) return false;
    color.set(id, GRAY);
    for (const child of adjacency.get(id) || []) {
      if (adjacency.has(child) && visit(child)) return true;
    }
    color.set(id, BLACK);
    return false;
  };
  for (const id of adjacency.keys()) {
    if (visit(id)) return true;
  }
  return false;
}

function checkPolicyGraph(artifact) {
  const violations = [];
  if (!artifact || typeof artifact !== 'object') {
    violations.push(violation('policy-graph/not-an-object', 'artifact must be an object'));
    return violations;
  }
  if (!Array.isArray(artifact.nodes) || artifact.nodes.length === 0) {
    violations.push(violation('policy-graph/no-nodes', 'nodes must be a non-empty array'));
    return violations;
  }
  if (!isNonEmptyString(artifact.root)) {
    violations.push(violation('policy-graph/missing-root', 'root must be a non-empty string'));
  }
  const ids = new Set();
  for (const node of artifact.nodes) {
    if (!node || typeof node !== 'object') {
      violations.push(violation('policy-graph/bad-node', 'node must be an object'));
      continue;
    }
    if (!isNonEmptyString(node.id)) {
      violations.push(violation('policy-graph/node-missing-id', 'node id must be a non-empty string'));
      continue;
    }
    if (ids.has(node.id)) {
      violations.push(violation('policy-graph/duplicate-id', `duplicate node id ${node.id}`));
    }
    ids.add(node.id);
    if (node.kind === 'leaf') {
      if (!isNonEmptyString(node.predicate)) {
        violations.push(violation('policy-graph/leaf-missing-predicate', `leaf ${node.id} lacks machine-checkable predicate`));
      }
    } else if (node.kind === 'and' || node.kind === 'or' || node.kind === 'not') {
      if (!Array.isArray(node.children) || node.children.length === 0) {
        violations.push(violation('policy-graph/internal-missing-children', `internal node ${node.id} lacks children`));
      }
    } else {
      violations.push(violation('policy-graph/unknown-kind', `node ${node.id} has unknown kind`));
    }
  }
  if (isNonEmptyString(artifact.root) && !ids.has(artifact.root)) {
    violations.push(violation('policy-graph/root-not-found', `root ${artifact.root} not among nodes`));
  }
  if (detectCycle(artifact)) {
    violations.push(violation('policy-graph/cycle', 'policy graph must be acyclic'));
  }
  return violations;
}

function checkRetrieval(artifact) {
  const violations = [];
  if (!artifact || typeof artifact !== 'object') {
    violations.push(violation('retrieval/not-an-object', 'artifact must be an object'));
    return violations;
  }
  if (!Array.isArray(artifact.facts)) {
    violations.push(violation('retrieval/no-facts-array', 'facts must be an array'));
    return violations;
  }
  for (const fact of artifact.facts) {
    if (!fact || typeof fact !== 'object') {
      violations.push(violation('retrieval/bad-fact', 'fact must be an object'));
      continue;
    }
    if (!isNonEmptyString(fact.id)) {
      violations.push(violation('retrieval/fact-missing-id', 'fact id must be a non-empty string'));
    }
    if (!isNonEmptyString(fact.sourceLocator)) {
      violations.push(violation('retrieval/fact-missing-source-locator', `fact ${fact.id ?? '<unknown>'} lacks source locator`));
    }
  }
  return violations;
}

function checkGapAnalysis(artifact, context) {
  const violations = [];
  if (!artifact || typeof artifact !== 'object') {
    violations.push(violation('gap-analysis/not-an-object', 'artifact must be an object'));
    return violations;
  }
  if (!Array.isArray(artifact.openLeaves)) {
    violations.push(violation('gap-analysis/no-open-leaves', 'openLeaves must be an array'));
    return violations;
  }
  const policyGraph = context && context.policyGraph;
  const leafIds = collectLeafIds(policyGraph);
  if (leafIds.size === 0) {
    violations.push(violation('gap-analysis/missing-policy-graph', 'context.policyGraph with leaves is required'));
    return violations;
  }
  for (const leafId of artifact.openLeaves) {
    if (!isNonEmptyString(leafId) || !leafIds.has(leafId)) {
      violations.push(violation('gap-analysis/open-leaf-not-in-graph', `open leaf ${String(leafId)} is not a policy graph leaf`));
    }
  }
  return violations;
}

function checkSynthesis(artifact, context) {
  const violations = [];
  if (!artifact || typeof artifact !== 'object') {
    violations.push(violation('synthesis/not-an-object', 'artifact must be an object'));
    return violations;
  }
  if (!Array.isArray(artifact.assertions)) {
    violations.push(violation('synthesis/no-assertions', 'assertions must be an array'));
    return violations;
  }
  const verifiedFacts = (context && context.verifiedFacts) || [];
  const bad = countCitationViolations(artifact.assertions, verifiedFacts);
  if (bad > 0) {
    violations.push(violation('synthesis/citation-grounding-violation', `${bad} assertion(s) not citation-grounded`));
  }
  return violations;
}

function checkCritic(artifact, context) {
  const violations = [];
  if (!artifact || typeof artifact !== 'object') {
    violations.push(violation('critic/not-an-object', 'artifact must be an object'));
    return violations;
  }
  if (!Array.isArray(artifact.weaknesses)) {
    violations.push(violation('critic/no-weaknesses', 'weaknesses must be an array'));
    return violations;
  }
  const gap = context && context.gapAnalysis;
  if (!gap || !Array.isArray(gap.openLeaves)) {
    violations.push(violation('critic/missing-gap-analysis', 'context.gapAnalysis.openLeaves is required'));
    return violations;
  }
  const expected = new Set(gap.openLeaves.filter(isNonEmptyString));
  const actual = new Set(artifact.weaknesses.filter(isNonEmptyString));
  if (actual.size !== artifact.weaknesses.length) {
    violations.push(violation('critic/non-string-weakness', 'weaknesses must be non-empty strings'));
  }
  for (const id of expected) {
    if (!actual.has(id)) {
      violations.push(violation('critic/hidden-open-obligation', `open obligation ${id} not contested`));
    }
  }
  for (const id of actual) {
    if (!expected.has(id)) {
      violations.push(violation('critic/unsound-contest', `contested obligation ${id} is not open`));
    }
  }
  return violations;
}

/**
 * Boundary contract check for one agent artifact (paper §4.2).
 * Returns {ok, violations}; never throws on malformed input.
 */
export function checkAgentContract(role, artifact, context = {}) {
  if (!KNOWN_ROLES.has(role)) {
    return { ok: false, violations: [violation('contract/unknown-role', `unknown role ${String(role)}`)] };
  }
  let violations;
  switch (role) {
    case ROLE_POLICY_GRAPH:
      violations = checkPolicyGraph(artifact);
      break;
    case ROLE_RETRIEVAL:
      violations = checkRetrieval(artifact);
      break;
    case ROLE_GAP_ANALYSIS:
      violations = checkGapAnalysis(artifact, context);
      break;
    case ROLE_SYNTHESIS:
      violations = checkSynthesis(artifact, context);
      break;
    case ROLE_CRITIC:
      violations = checkCritic(artifact, context);
      break;
    default:
      violations = [violation('contract/unknown-role', `unknown role ${String(role)}`)];
  }
  return { ok: violations.length === 0, violations };
}

/**
 * Append-only merge of verified facts (paper Assumption 2).
 * Returns a new array; never retracts an existing fact.
 */
export function mergeVerifiedFacts(existing, incoming) {
  const merged = Array.isArray(existing) ? existing.slice() : [];
  const seen = new Set(merged.filter((f) => f && isNonEmptyString(f.id)).map((f) => f.id));
  if (Array.isArray(incoming)) {
    for (const fact of incoming) {
      if (!fact || typeof fact !== 'object') continue;
      if (!isNonEmptyString(fact.id)) continue;
      if (!isNonEmptyString(fact.sourceLocator)) continue;
      if (seen.has(fact.id)) continue;
      seen.add(fact.id);
      merged.push(fact);
    }
  }
  return merged;
}

export function apply(ctx, config = {}) {
  const service = {
    isCitationGrounded,
    gateDraft,
    countCitationViolations,
    checkAgentContract,
    mergeVerifiedFacts,
    indexVerifiedFacts,
    roles: {
      policyGraph: ROLE_POLICY_GRAPH,
      retrieval: ROLE_RETRIEVAL,
      gapAnalysis: ROLE_GAP_ANALYSIS,
      synthesis: ROLE_SYNTHESIS,
      critic: ROLE_CRITIC,
    },
    config: { ...config },
  };
  ctx.provide('agvfCitationGate', service);
  return service;
}
