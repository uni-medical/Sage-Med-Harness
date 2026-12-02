// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

const PLUGIN_NAME = 'dossier-memory';
const SECTION_NAME = 'dossier-memory:state';
const CONTEXT_NAME = 'dossier-memory:context';
const DEFAULT_MAX_FACTS = 512;
const DEFAULT_MAX_ASSERTIONS = 256;
const DEFAULT_MAX_TRACE = 512;

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function assertNonEmptyString(v, label) {
  if (!isNonEmptyString(v)) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function assertPlainObject(v, label) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    throw new TypeError(`${label} must be a plain object`);
  }
  return v;
}

function assertPositiveInt(v, label) {
  if (!Number.isInteger(v) || v <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
  }
  return v;
}

function stableKey(parts) {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 32);
}

/**
 * Normalize a policy graph into a deterministic, acyclic-checked structure.
 * Graph shape: { root: string, nodes: { [id]: { kind: 'leaf'|'and'|'or'|'not', predicate?, children? } } }
 * Returns a frozen normalized copy. Throws on malformed or cyclic graphs.
 */
export function normalizePolicyGraph(graph) {
  assertPlainObject(graph, 'policyGraph');
  assertNonEmptyString(graph.root, 'policyGraph.root');
  assertPlainObject(graph.nodes, 'policyGraph.nodes');
  const ids = Object.keys(graph.nodes);
  if (ids.length === 0) throw new TypeError('policyGraph.nodes must not be empty');
  if (!Object.prototype.hasOwnProperty.call(graph.nodes, graph.root)) {
    throw new TypeError(`policyGraph.root ${graph.root} is not present in nodes`);
  }
  const nodes = {};
  for (const id of ids) {
    const raw = assertPlainObject(graph.nodes[id], `policyGraph.nodes[${id}]`);
    const kind = raw.kind;
    if (kind === 'leaf') {
      assertNonEmptyString(raw.predicate, `policyGraph.nodes[${id}].predicate`);
      nodes[id] = Object.freeze({ id, kind: 'leaf', predicate: raw.predicate });
    } else if (kind === 'and' || kind === 'or') {
      if (!Array.isArray(raw.children) || raw.children.length === 0) {
        throw new TypeError(`policyGraph.nodes[${id}].children must be a non-empty array`);
      }
      for (const c of raw.children) {
        if (!Object.prototype.hasOwnProperty.call(graph.nodes, c)) {
          throw new TypeError(`policyGraph.nodes[${id}] references unknown child ${c}`);
        }
      }
      nodes[id] = Object.freeze({ id, kind, children: Object.freeze([...raw.children]) });
    } else if (kind === 'not') {
      if (!Array.isArray(raw.children) || raw.children.length !== 1) {
        throw new TypeError(`policyGraph.nodes[${id}].children must have exactly one entry for 'not'`);
      }
      if (!Object.prototype.hasOwnProperty.call(graph.nodes, raw.children[0])) {
        throw new TypeError(`policyGraph.nodes[${id}] references unknown child ${raw.children[0]}`);
      }
      nodes[id] = Object.freeze({ id, kind: 'not', children: Object.freeze([raw.children[0]]) });
    } else {
      throw new TypeError(`policyGraph.nodes[${id}].kind must be leaf|and|or|not`);
    }
  }
  // cycle detection over the reachable subgraph
  const state = new Map();
  const visit = (id) => {
    const s = state.get(id);
    if (s === 'visiting') throw new TypeError(`policyGraph contains a cycle at ${id}`);
    if (s === 'done') return;
    state.set(id, 'visiting');
    const node = nodes[id];
    if (node.children) for (const c of node.children) visit(c);
    state.set(id, 'done');
  };
  visit(graph.root);
  return Object.freeze({ root: graph.root, nodes: Object.freeze(nodes) });
}

/**
 * Evaluate the policy graph against a set of satisfied predicate keys.
 * Returns { satisfied: boolean, openLeaves: string[] } where openLeaves are
 * leaf ids whose predicate is not satisfied (deterministic order).
 */
export function evaluatePolicyGraph(graph, satisfiedPredicates) {
  const g = graph && graph.nodes ? graph : normalizePolicyGraph(graph);
  const sat = satisfiedPredicates instanceof Set ? satisfiedPredicates : new Set(satisfiedPredicates || []);
  const memo = new Map();
  const evalNode = (id) => {
    if (memo.has(id)) return memo.get(id);
    const node = g.nodes[id];
    let value;
    if (node.kind === 'leaf') {
      value = sat.has(node.predicate);
    } else if (node.kind === 'and') {
      value = node.children.every((c) => evalNode(c));
    } else if (node.kind === 'or') {
      value = node.children.some((c) => evalNode(c));
    } else {
      value = !evalNode(node.children[0]);
    }
    memo.set(id, value);
    return value;
  };
  const satisfied = evalNode(g.root);
  const openLeaves = [];
  const seen = new Set();
  const collect = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    const node = g.nodes[id];
    if (node.kind === 'leaf') {
      if (!sat.has(node.predicate)) openLeaves.push(id);
      return;
    }
    for (const c of node.children) collect(c);
  };
  collect(g.root);
  openLeaves.sort();
  return { satisfied, openLeaves };
}

/**
 * Create an in-memory dossier store. Pure logic, no I/O.
 */
export function createDossier(options = {}) {
  const maxFacts = options.maxFacts === undefined ? DEFAULT_MAX_FACTS : assertPositiveInt(options.maxFacts, 'maxFacts');
  const maxAssertions = options.maxAssertions === undefined ? DEFAULT_MAX_ASSERTIONS : assertPositiveInt(options.maxAssertions, 'maxAssertions');
  const maxTrace = options.maxTrace === undefined ? DEFAULT_MAX_TRACE : assertPositiveInt(options.maxTrace, 'maxTrace');

  let version = 0;
  let policyGraph = null;
  const facts = new Map(); // factId -> { id, predicate, sourceLocator, text }
  const anchors = new Map(); // predicate -> Set(factId)
  const assertions = new Map(); // assertionId -> { id, text, citations: string[] }
  const trace = [];

  const bump = () => {
    version += 1;
    return version;
  };

  const record = (agent, summary, openObligations) => {
    trace.push(Object.freeze({
      version,
      agent: String(agent),
      summary: String(summary),
      openObligations: Object.freeze([...(openObligations || [])]),
    }));
    while (trace.length > maxTrace) trace.shift();
  };

  const api = {
    get version() {
      return version;
    },
    setPolicyGraph(graph) {
      if (policyGraph !== null) {
        throw new Error('policy graph is fixed for the episode (Assumption 1)');
      }
      policyGraph = normalizePolicyGraph(graph);
      bump();
      record('policy-ingestion', 'policy graph fixed', []);
      return policyGraph;
    },
    getPolicyGraph() {
      return policyGraph;
    },
    /** Append-only verified fact insertion. Duplicate fact ids are rejected. */
    addFact(fact) {
      assertPlainObject(fact, 'fact');
      const id = assertNonEmptyString(fact.id, 'fact.id');
      const predicate = assertNonEmptyString(fact.predicate, 'fact.predicate');
      const sourceLocator = assertNonEmptyString(fact.sourceLocator, 'fact.sourceLocator');
      if (facts.has(id)) throw new Error(`fact ${id} already recorded; evidence store is append-only`);
      if (facts.size >= maxFacts) throw new Error(`fact capacity ${maxFacts} exceeded`);
      const stored = Object.freeze({ id, predicate, sourceLocator, text: typeof fact.text === 'string' ? fact.text : '' });
      facts.set(id, stored);
      if (!anchors.has(predicate)) anchors.set(predicate, new Set());
      anchors.get(predicate).add(id);
      bump();
      return stored;
    },
    hasFact(id) {
      return facts.has(id);
    },
    getFact(id) {
      return facts.get(id) || null;
    },
    listFacts() {
      return [...facts.values()];
    },
    satisfiedPredicates() {
      return new Set(anchors.keys());
    },
    /**
     * Record a draft assertion. Rejected unless every citation resolves to a
     * recorded fact (deterministic citation-grounding gate).
     */
    addAssertion(assertion) {
      assertPlainObject(assertion, 'assertion');
      const id = assertNonEmptyString(assertion.id, 'assertion.id');
      const text = assertNonEmptyString(assertion.text, 'assertion.text');
      if (!Array.isArray(assertion.citations) || assertion.citations.length === 0) {
        throw new Error(`assertion ${id} rejected: no citations (citation-grounding gate)`);
      }
      const citations = [];
      for (const c of assertion.citations) {
        if (!isNonEmptyString(c)) throw new TypeError(`assertion ${id} has a non-string citation`);
        if (!facts.has(c)) throw new Error(`assertion ${id} rejected: citation ${c} is not a verified fact`);
        citations.push(c);
      }
      if (assertions.has(id)) throw new Error(`assertion ${id} already recorded`);
      if (assertions.size >= maxAssertions) throw new Error(`assertion capacity ${maxAssertions} exceeded`);
      const stored = Object.freeze({ id, text, citations: Object.freeze(citations) });
      assertions.set(id, stored);
      bump();
      return stored;
    },
    listAssertions() {
      return [...assertions.values()];
    },
    /** Open leaf obligations given current evidence. */
    openObligations() {
      if (!policyGraph) return [];
      return evaluatePolicyGraph(policyGraph, api.satisfiedPredicates()).openLeaves;
    },
    isPolicySatisfied() {
      if (!policyGraph) return false;
      return evaluatePolicyGraph(policyGraph, api.satisfiedPredicates()).satisfied;
    },
    /**
     * Turn a contested-obligation set into targeted retrieval queries for the
     * next round. Unknown obligation ids are rejected.
     */
    targetedQueries(contested) {
      if (!Array.isArray(contested)) throw new TypeError('contested must be an array');
      if (!policyGraph) throw new Error('policy graph not set');
      const open = new Set(api.openObligations());
      const queries = [];
      for (const id of contested) {
        if (!isNonEmptyString(id)) throw new TypeError('contested entries must be non-empty strings');
        const node = policyGraph.nodes[id];
        if (!node || node.kind !== 'leaf') throw new Error(`contested obligation ${id} is not a leaf`);
        if (!open.has(id)) throw new Error(`contested obligation ${id} is already satisfied`);
        queries.push(Object.freeze({ obligation: id, predicate: node.predicate }));
      }
      queries.sort((a, b) => (a.obligation < b.obligation ? -1 : a.obligation > b.obligation ? 1 : 0));
      return queries;
    },
    recordRound(agent, summary) {
      assertNonEmptyString(agent, 'agent');
      assertNonEmptyString(summary, 'summary');
      record(agent, summary, api.openObligations());
      return version;
    },
    getTrace() {
      return [...trace];
    },
    snapshot() {
      return Object.freeze({
        version,
        policyGraph,
        facts: Object.freeze([...facts.values()]),
        assertions: Object.freeze([...assertions.values()]),
        openObligations: Object.freeze(api.openObligations()),
        satisfied: api.isPolicySatisfied(),
        trace: Object.freeze([...trace]),
      });
    },
    render() {
      const snap = api.snapshot();
      // Facts are append-only, so a 1-based position in the fact list is a
      // stable reference. Assertions cite their support set by those positions
      // so that each fact id is materialized exactly once in the rendered
      // dossier (the fact list); the canonical citation ids stay in snapshot().
      const factPosition = new Map();
      snap.facts.forEach((fact, index) => factPosition.set(fact.id, index + 1));
      const lines = [];
      lines.push(`dossier version: ${snap.version}`);
      lines.push(`policy satisfied: ${snap.satisfied ? 'yes' : 'no'}`);
      lines.push(`verified facts: ${snap.facts.length}`);
      for (const f of snap.facts) {
        lines.push(`- fact ${f.id} [${f.predicate}] <- ${f.sourceLocator}`);
      }
      lines.push(`draft assertions: ${snap.assertions.length}`);
      for (const a of snap.assertions) {
        const refs = a.citations.map((cited) => {
          const position = factPosition.get(cited);
          return position === undefined ? `unresolved:${cited}` : `fact#${position}`;
        });
        lines.push(`- assertion ${a.id} cites ${refs.join(',')}`);
      }
      lines.push(`open obligations: ${snap.openObligations.length === 0 ? 'none' : snap.openObligations.join(',')}`);
      return lines.join('\n');
    },
  };
  return api;
}

/**
 * DSH ESM plugin entry point.
 */
export const name = PLUGIN_NAME;
export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const cfg = config && typeof config === 'object' ? config : {};
  const dossier = createDossier({
    maxFacts: cfg.maxFacts,
    maxAssertions: cfg.maxAssertions,
    maxTrace: cfg.maxTrace,
  });
  if (cfg.policyGraph) dossier.setPolicyGraph(cfg.policyGraph);

  const service = Object.freeze({
    dossier,
    snapshot: () => dossier.snapshot(),
    render: () => dossier.render(),
  });
  if (typeof ctx.provide === 'function') {
    ctx.provide('dossierMemory', service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 40,
      text: () => `Shared appeal dossier (append-only, versioned).\n${dossier.render()}`,
    });
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 40,
      text: () => {
        const snap = dossier.snapshot();
        return `dossier v${snap.version}; open obligations: ${snap.openObligations.join(',') || 'none'}`;
      },
    });
  }
  return service;
}

export default { name, inject, apply };
