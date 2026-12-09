// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'deeproot-kg-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'deeprootKgMemory';

// ---- Tier ladder: T1 strongest .. T4 weakest ----
export const TIER_RANK = Object.freeze({ T1: 1, T2: 2, T3: 3, T4: 4 });

// Flat priors per evidence type (paper Table S3), used only as defaults.
export const DEFAULT_PRIORS = Object.freeze({
  'coconut organism canonical': { tier: 'T1', confidence: 0.75 },
  'pubchem chemical canonical': { tier: 'T1', confidence: 0.75 },
  'coconut organism alias': { tier: 'T2', confidence: 0.55 },
  'coconut organism unverified': { tier: 'T3', confidence: 0.5 },
  'pubchem chemical unverified': { tier: 'T3', confidence: 0.5 },
  'pubchem chemical formula': { tier: 'T4', confidence: 0.5 },
  'chembl mechanism': { tier: 'T1', confidence: 0.95 },
  'chembl activity strong': { tier: 'T2', confidence: 0.75 },
  'chembl activity moderate': { tier: 'T3', confidence: 0.6 },
  'chembl activity weak': { tier: 'T4', confidence: 0.4 },
  'chembl phenotypic': { tier: 'T4', confidence: 0.4 },
  'ncbi pathogen consensus': { tier: 'T1', confidence: 0.92 },
  'ot association strong': { tier: 'T1', confidence: 0.85 },
  'ot association moderate': { tier: 'T2', confidence: 0.7 },
  'ot association weak': { tier: 'T3', confidence: 0.45 },
  'icd10 exact': { tier: 'T1', confidence: 0.8 },
  'mesh exact': { tier: 'T1', confidence: 0.8 },
  'snomed exact': { tier: 'T1', confidence: 0.8 },
  'syndrome component': { tier: 'T2', confidence: 0.7 },
  'clinical phase 4': { tier: 'T1', confidence: 0.95 },
  'clinical phase 3': { tier: 'T1', confidence: 0.85 },
  'clinical phase 2': { tier: 'T2', confidence: 0.65 },
  'clinical phase 1': { tier: 'T3', confidence: 0.45 },
});

const NODE_TYPES = new Set([
  'Source',
  'TraditionalMalady',
  'ModernDisease',
  'ChemicalCompound',
  'BiologicalTarget',
  'PreparationMethod',
]);

const EDGE_TYPES = new Set([
  'TREATS_TRADITIONALLY',
  'MAPS_TO',
  'IS_EXTRACTED_FROM',
  'TARGETS',
  'RELATES_TO',
  'KNOWN_TREATS',
  'PREPARED_AS',
]);

function fail(msg) {
  throw new Error(`[${PREFIX}] ${msg}`);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function clamp01(x) {
  if (typeof x !== 'number' || Number.isNaN(x)) return null;
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

function stableId(parts) {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16);
}

/**
 * Create an in-memory typed graph store (long-term memory).
 * Nodes: {id, type, name, props}
 * Edges: {id, type, from, to, evidenceType, tier, confidence, provenance, rawScores}
 */
export function createGraphStore() {
  const nodes = new Map();
  const edges = new Map();

  function addNode(node) {
    if (!isPlainObject(node)) fail('node must be an object');
    if (typeof node.name !== 'string' || node.name.length === 0) fail('node.name required');
    if (!NODE_TYPES.has(node.type)) fail(`unknown node type: ${String(node.type)}`);
    const id = node.id || `${node.type}:${node.name}`;
    const existing = nodes.get(id);
    const props = isPlainObject(node.props) ? { ...node.props } : {};
    if (existing) {
      existing.props = { ...existing.props, ...props };
      return existing;
    }
    const rec = { id, type: node.type, name: node.name, props };
    nodes.set(id, rec);
    return rec;
  }

  function addEdge(edge) {
    if (!isPlainObject(edge)) fail('edge must be an object');
    if (!EDGE_TYPES.has(edge.type)) fail(`unknown edge type: ${String(edge.type)}`);
    if (!nodes.has(edge.from)) fail(`edge.from not found: ${String(edge.from)}`);
    if (!nodes.has(edge.to)) fail(`edge.to not found: ${String(edge.to)}`);
    // IS_EXTRACTED_FROM is stored in its traversal orientation Source -> ChemicalCompound
    // so that findMechanisticChains/sourceTargetConvergence can walk out of the Source.
    // Writers that pass the provenance orientation Compound -> Source are normalised instead
    // of silently creating an edge the assembly layer can never traverse.
    let from = edge.from;
    let to = edge.to;
    if (edge.type === 'IS_EXTRACTED_FROM') {
      const fromType = nodes.get(from).type;
      const toType = nodes.get(to).type;
      if (fromType === 'ChemicalCompound' && toType === 'Source') {
        from = edge.to;
        to = edge.from;
      }
      const srcType = nodes.get(from).type;
      const cmpType = nodes.get(to).type;
      if (srcType !== 'Source' || cmpType !== 'ChemicalCompound') {
        fail('IS_EXTRACTED_FROM must connect Source and ChemicalCompound');
      }
    }
    const prior = DEFAULT_PRIORS[edge.evidenceType];
    const tier = edge.tier || (prior && prior.tier);
    if (!tier || !(tier in TIER_RANK)) fail(`edge.tier unresolved for evidenceType ${String(edge.evidenceType)}`);
    let confidence = edge.confidence;
    if (confidence === undefined || confidence === null) {
      confidence = prior ? prior.confidence : null;
    }
    confidence = clamp01(confidence);
    if (confidence === null) fail('edge.confidence must be a number in [0,1]');
    const rawScores = isPlainObject(edge.rawScores) ? { ...edge.rawScores } : {};
    const id = edge.id || stableId([edge.type, from, to, edge.evidenceType || '']);
    const rec = {
      id,
      type: edge.type,
      from,
      to,
      evidenceType: edge.evidenceType || null,
      tier,
      confidence,
      provenance: edge.provenance || null,
      rawScores,
    };
    edges.set(id, rec);
    return rec;
  }

  function getNode(id) {
    return nodes.get(id) || null;
  }

  function outEdges(nodeId, type) {
    const out = [];
    for (const e of edges.values()) {
      if (e.from !== nodeId) continue;
      if (type && e.type !== type) continue;
      out.push(e);
    }
    return out;
  }

  function inEdges(nodeId, type) {
    const out = [];
    for (const e of edges.values()) {
      if (e.to !== nodeId) continue;
      if (type && e.type !== type) continue;
      out.push(e);
    }
    return out;
  }

  function allNodes() {
    return [...nodes.values()];
  }

  function allEdges() {
    return [...edges.values()];
  }

  function size() {
    return { nodes: nodes.size, edges: edges.size };
  }

  return { addNode, addEdge, getNode, outEdges, inEdges, allNodes, allEdges, size };
}

/**
 * Path scoring: bucket = weakest-link tier (min rank), score = product of confidences.
 * Returns {bucket, score} where bucket is the tier label of the weakest edge.
 */
export function scorePath(edges) {
  if (!Array.isArray(edges) || edges.length === 0) fail('scorePath requires a non-empty edge array');
  let worstRank = 0;
  let worstTier = null;
  let score = 1;
  for (const e of edges) {
    if (!isPlainObject(e)) fail('path edge must be an object');
    const rank = TIER_RANK[e.tier];
    if (!rank) fail(`invalid tier on path edge: ${String(e.tier)}`);
    const c = clamp01(e.confidence);
    if (c === null) fail('path edge confidence must be a number in [0,1]');
    if (rank > worstRank) {
      worstRank = rank;
      worstTier = e.tier;
    }
    score *= c;
  }
  return { bucket: worstTier, bucketRank: worstRank, score };
}

/**
 * Lexicographic ordering: bucket primary (T1 best), score descending tiebreak.
 * Returns negative if a ranks before b.
 */
export function comparePaths(a, b) {
  const ra = TIER_RANK[a.bucket];
  const rb = TIER_RANK[b.bucket];
  if (ra !== rb) return ra - rb;
  if (a.score !== b.score) return b.score - a.score;
  return 0;
}

/**
 * Enumerate mechanistic chains Source -> Compound -> Target -> Disease
 * that close the loop onto the given disease node.
 */
export function findMechanisticChains(store, sourceId, diseaseId, opts = {}) {
  const maxChains = Number.isInteger(opts.maxChains) && opts.maxChains > 0 ? opts.maxChains : 5;
  const source = store.getNode(sourceId);
  const disease = store.getNode(diseaseId);
  if (!source || source.type !== 'Source') fail(`source node not found or wrong type: ${String(sourceId)}`);
  if (!disease || disease.type !== 'ModernDisease') fail(`disease node not found or wrong type: ${String(diseaseId)}`);

  const chains = [];
  for (const ext of store.outEdges(sourceId, 'IS_EXTRACTED_FROM')) {
    const compound = store.getNode(ext.to);
    if (!compound || compound.type !== 'ChemicalCompound') continue;
    for (const tgt of store.outEdges(compound.id, 'TARGETS')) {
      const target = store.getNode(tgt.to);
      if (!target || target.type !== 'BiologicalTarget') continue;
      for (const rel of store.outEdges(target.id, 'RELATES_TO')) {
        if (rel.to !== diseaseId) continue;
        const pathEdges = [ext, tgt, rel];
        const scored = scorePath(pathEdges);
        chains.push({
          compound: compound.name,
          target: target.name,
          disease: disease.name,
          bucket: scored.bucket,
          score: scored.score,
          edges: pathEdges.map((e) => ({
            type: e.type,
            evidenceType: e.evidenceType,
            tier: e.tier,
            confidence: e.confidence,
            provenance: e.provenance,
            rawScores: e.rawScores,
          })),
        });
      }
    }
  }
  chains.sort(comparePaths);
  return chains.slice(0, maxChains);
}

/**
 * Deterministic Pass-1 signals for a (source, malady) claim.
 */
export function computePass1Signals(store, sourceId, maladyId, diseaseId) {
  const source = store.getNode(sourceId);
  const malady = store.getNode(maladyId);
  if (!source || source.type !== 'Source') fail(`source node not found: ${String(sourceId)}`);
  if (!malady || malady.type !== 'TraditionalMalady') fail(`malady node not found: ${String(maladyId)}`);

  const treatsEdge = store.outEdges(sourceId, 'TREATS_TRADITIONALLY').find((e) => e.to === maladyId);
  const mapsEdges = store.outEdges(maladyId, 'MAPS_TO');
  const primaryMap = mapsEdges.find((e) => (e.rawScores && e.rawScores.role === 'primary') || !e.rawScores || !e.rawScores.role) || mapsEdges[0] || null;
  const effectiveDiseaseId = diseaseId || (primaryMap ? primaryMap.to : null);

  const bucketCounts = { T1: 0, T2: 0, T3: 0, T4: 0 };
  let loopClosures = 0;
  let topBucketScore = 0;
  let topBucket = null;

  if (effectiveDiseaseId) {
    const chains = findMechanisticChains(store, sourceId, effectiveDiseaseId, { maxChains: 1000 });
    for (const ch of chains) {
      bucketCounts[ch.bucket] = (bucketCounts[ch.bucket] || 0) + 1;
      loopClosures += 1;
      if (topBucket === null || comparePaths(ch, { bucket: topBucket, score: topBucketScore }) < 0) {
        topBucket = ch.bucket;
        topBucketScore = ch.score;
      }
    }
  }

  return {
    claim: {
      source: source.name,
      sourceAliases: Array.isArray(source.props.aliases) ? source.props.aliases : [],
      malady: malady.name,
      maladyDescription: typeof malady.props.description === 'string' ? malady.props.description : null,
      mappedDisease: effectiveDiseaseId ? (store.getNode(effectiveDiseaseId) || {}).name || null : null,
      mappingRationale: primaryMap && primaryMap.rawScores && typeof primaryMap.rawScores.rationale === 'string' ? primaryMap.rawScores.rationale : null,
      treatsEvidenceSpan: treatsEdge && treatsEdge.rawScores && typeof treatsEdge.rawScores.evidenceSpan === 'string' ? treatsEdge.rawScores.evidenceSpan : null,
    },
    pass1: {
      bucketDistribution: bucketCounts,
      loopClosureCount: loopClosures,
      topBucket,
      topBucketScore,
    },
  };
}

/**
 * Target genericity: number of distinct diseases reachable from a target.
 */
export function targetGenericity(store, targetId) {
  const target = store.getNode(targetId);
  if (!target || target.type !== 'BiologicalTarget') fail(`target node not found: ${String(targetId)}`);
  const diseases = new Set();
  for (const rel of store.outEdges(targetId, 'RELATES_TO')) {
    diseases.add(rel.to);
  }
  return { target: target.name, diseaseCount: diseases.size, generic: diseases.size >= 50 };
}

/**
 * Source-level target convergence: targets hit by >= 2 compounds of the same source.
 */
export function sourceTargetConvergence(store, sourceId) {
  const source = store.getNode(sourceId);
  if (!source || source.type !== 'Source') fail(`source node not found: ${String(sourceId)}`);
  const byTarget = new Map();
  for (const ext of store.outEdges(sourceId, 'IS_EXTRACTED_FROM')) {
    for (const tgt of store.outEdges(ext.to, 'TARGETS')) {
      if (!byTarget.has(tgt.to)) byTarget.set(tgt.to, new Set());
      byTarget.get(tgt.to).add(ext.to);
    }
  }
  const converged = [];
  for (const [targetId, compounds] of byTarget) {
    if (compounds.size >= 2) {
      const t = store.getNode(targetId);
      converged.push({ target: t ? t.name : targetId, compoundCount: compounds.size });
    }
  }
  converged.sort((a, b) => b.compoundCount - a.compoundCount || a.target.localeCompare(b.target));
  return converged;
}

/**
 * Compound profile: KNOWN_TREATS for other diseases + target spectrum.
 */
export function compoundProfile(store, compoundId) {
  const compound = store.getNode(compoundId);
  if (!compound || compound.type !== 'ChemicalCompound') fail(`compound node not found: ${String(compoundId)}`);
  const knownTreats = store.outEdges(compoundId, 'KNOWN_TREATS').map((e) => {
    const d = store.getNode(e.to);
    return {
      disease: d ? d.name : e.to,
      clinicalPhase: e.rawScores && typeof e.rawScores.clinicalPhase === 'number' ? e.rawScores.clinicalPhase : null,
    };
  });
  const targets = store.outEdges(compoundId, 'TARGETS').map((e) => {
    const t = store.getNode(e.to);
    return { target: t ? t.name : e.to, tier: e.tier, confidence: e.confidence };
  });
  return { compound: compound.name, knownTreats, targets };
}

/**
 * Assemble the structured context payload for a claim (paper Appendix A.3).
 */
export function assembleClaimContext(store, sourceId, maladyId, opts = {}) {
  const topK = Number.isInteger(opts.topK) && opts.topK > 0 ? opts.topK : 5;
  const signals = computePass1Signals(store, sourceId, maladyId, opts.diseaseId);
  const diseaseId = opts.diseaseId || null;
  const effectiveDiseaseId = diseaseId || (signals.claim.mappedDisease
    ? (store.allNodes().find((n) => n.type === 'ModernDisease' && n.name === signals.claim.mappedDisease) || {}).id
    : null);

  const chains = effectiveDiseaseId
    ? findMechanisticChains(store, sourceId, effectiveDiseaseId, { maxChains: topK })
    : [];

  const compoundIds = new Set();
  for (const ext of store.outEdges(sourceId, 'IS_EXTRACTED_FROM')) compoundIds.add(ext.to);
  const profiles = [...compoundIds].slice(0, 10).map((cid) => compoundProfile(store, cid));

  const targetIds = new Set();
  for (const cid of compoundIds) {
    for (const t of store.outEdges(cid, 'TARGETS')) targetIds.add(t.to);
  }
  const genericity = [...targetIds].slice(0, 10).map((tid) => targetGenericity(store, tid));

  const convergence = sourceTargetConvergence(store, sourceId);

  const siblings = [];
  for (const e of store.outEdges(sourceId, 'TREATS_TRADITIONALLY')) {
    if (e.to === maladyId) continue;
    const m = store.getNode(e.to);
    siblings.push({ malady: m ? m.name : e.to, tier: e.tier, confidence: e.confidence });
  }

  return {
    claim: signals.claim,
    pass1: signals.pass1,
    topChains: chains,
    compoundProfiles: profiles,
    targetGenericity: genericity,
    sourceTargetConvergence: convergence,
    siblingClaims: siblings,
  };
}

/**
 * Render the assembled payload as a deterministic text block for the prompt.
 */
export function renderContextBlock(payload) {
  if (!isPlainObject(payload)) fail('renderContextBlock requires a payload object');
  const lines = [];
  lines.push('## DeepRoot KG memory context');
  const c = payload.claim || {};
  lines.push(`claim: source=${c.source || '?'} malady=${c.malady || '?'} disease=${c.mappedDisease || 'none'}`);
  if (c.treatsEvidenceSpan) lines.push(`evidence_span: ${c.treatsEvidenceSpan}`);
  const p1 = payload.pass1 || {};
  const dist = p1.bucketDistribution || {};
  lines.push(`pass1: loop_closures=${p1.loopClosureCount || 0} top_bucket=${p1.topBucket || 'none'} top_score=${typeof p1.topBucketScore === 'number' ? p1.topBucketScore.toFixed(4) : '0.0000'} buckets=T1:${dist.T1 || 0},T2:${dist.T2 || 0},T3:${dist.T3 || 0},T4:${dist.T4 || 0}`);
  const chains = Array.isArray(payload.topChains) ? payload.topChains : [];
  if (chains.length === 0) {
    lines.push('top_chains: none (no loop-closing path to the mapped disease)');
  } else {
    lines.push('top_chains:');
    for (const ch of chains) {
      lines.push(`  - ${ch.compound} -> ${ch.target} -> ${ch.disease} [bucket=${ch.bucket} score=${ch.score.toFixed(4)}]`);
    }
  }
  const conv = Array.isArray(payload.sourceTargetConvergence) ? payload.sourceTargetConvergence : [];
  if (conv.length > 0) {
    lines.push(`source_target_convergence: ${conv.map((x) => `${x.target}(${x.compoundCount})`).join(', ')}`);
  }
  const gen = Array.isArray(payload.targetGenericity) ? payload.targetGenericity : [];
  const generic = gen.filter((g) => g.generic);
  if (generic.length > 0) {
    lines.push(`generic_targets: ${generic.map((g) => `${g.target}(${g.diseaseCount})`).join(', ')}`);
  }
  const sib = Array.isArray(payload.siblingClaims) ? payload.siblingClaims : [];
  if (sib.length > 0) {
    lines.push(`sibling_claims: ${sib.map((s) => `${s.malady}[${s.tier}]`).join(', ')}`);
  }
  return lines.join('\n');
}

/**
 * DSH plugin apply: registers a dynamic prompt context that re-renders on each assemble.
 */
export function apply(ctx, config = {}) {
  if (!ctx || !ctx.systemPrompt) fail('ctx.systemPrompt is required');
  const store = createGraphStore();
  const state = { sourceId: null, maladyId: null, diseaseId: null, topK: 5 };

  if (isPlainObject(config)) {
    if (Array.isArray(config.nodes)) {
      for (const n of config.nodes) store.addNode(n);
    }
    if (Array.isArray(config.edges)) {
      for (const e of config.edges) store.addEdge(e);
    }
    if (typeof config.sourceId === 'string') state.sourceId = config.sourceId;
    if (typeof config.maladyId === 'string') state.maladyId = config.maladyId;
    if (typeof config.diseaseId === 'string') state.diseaseId = config.diseaseId;
    if (Number.isInteger(config.topK) && config.topK > 0) state.topK = config.topK;
  }

  const service = {
    store,
    setFocus(next = {}) {
      // An explicit null clears the focus; undefined leaves the current value untouched.
      for (const key of ['sourceId', 'maladyId', 'diseaseId']) {
        if (next[key] === null) state[key] = null;
        else if (typeof next[key] === 'string') state[key] = next[key];
      }
      if (next.topK === null) state.topK = 5;
      else if (Number.isInteger(next.topK) && next.topK > 0) state.topK = next.topK;
    },
    getFocus() {
      return { ...state };
    },
    assembleContext() {
      if (!state.sourceId || !state.maladyId) {
        return `${PREFIX}: no claim focus set; graph holds ${store.size().nodes} nodes / ${store.size().edges} edges.`;
      }
      const payload = assembleClaimContext(store, state.sourceId, state.maladyId, {
        topK: state.topK,
        diseaseId: state.diseaseId || undefined,
      });
      return renderContextBlock(payload);
    },
  };

  ctx.systemPrompt.context({
    name: `${PREFIX}:claimContext`,
    order: 40,
    text: () => service.assembleContext(),
  });

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  return service;
}
