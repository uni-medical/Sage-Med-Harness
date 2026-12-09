// LOCKED: false
// LOCKED: false
//
// DeepRoot-style staged pipeline orchestration extension for DSH.
//
// Repair note: the previous revision imported `definePlugin` from `@dsh/core`,
// a package that does not exist in DSH, so the entry never activated. A DSH
// plugin is a plain cordis plugin (name / inject / apply), so the import is
// gone and every deterministic paper mechanism below is preserved verbatim.
//
// What was missing was a consumer: the old revision only injected prompt text.
// This revision adds `createPipeline()`, which actually drives the seven
// assembly stages in planned order, gates them with the deterministic
// predicates, verifies every evidence span before downstream stages see it,
// and is reachable from a model turn through the `deeproot_pipeline` tool.
//
// Scope limitation, not hidden: there is no Neo4j store, no ChEMBL/COCONUT/
// Ontology grounding client, and no critic LLM. Stage output therefore lives in
// memory for the lifetime of one pipeline instance; evidence verification runs
// against the caller-supplied corpus chunk; ontology codes are only recovered
// from caller-supplied candidate lists. No clinical claim is made.

import { randomUUID } from 'node:crypto';

const PREFIX = 'deeproot-pipeline';

// ---------- 纯逻辑：tier 与先验 ----------
const TIER_ORDER = { T1: 1, T2: 2, T3: 3, T4: 4 };

const EDGE_PRIORS = {
  'coconut organism canonical': { tier: 'T1', c: 0.75 },
  'pubchem chemical canonical': { tier: 'T1', c: 0.7 },
  'coconut organism alias': { tier: 'T2', c: 0.55 },
  'coconut organism unverified': { tier: 'T3', c: 0.5 },
  'pubchem chemical unverified': { tier: 'T3', c: 0.55 },
  'pubchem chemical formula': { tier: 'T4', c: 0.5 },
  'chembl mechanism': { tier: 'T1', c: 0.95 },
  'chembl activity strong': { tier: 'T2', c: 0.75 },
  'chembl activity moderate': { tier: 'T3', c: 0.6 },
  'chembl activity weak': { tier: 'T4', c: 0.4 },
  'chembl phenotypic': { tier: 'T4', c: 0.4 },
  'ncbi pathogen consensus': { tier: 'T1', c: 0.92 },
  'ot association strong': { tier: 'T1', c: 0.85 },
  'ot association moderate': { tier: 'T2', c: 0.7 },
  'ot association weak': { tier: 'T3', c: 0.45 },
  'icd10 exact': { tier: 'T1', c: 0.85 },
  'mesh exact': { tier: 'T1', c: 0.8 },
  'snomed exact': { tier: 'T1', c: 0.8 },
  'syndrome component': { tier: 'T2', c: 0.7 },
  'clinical phase 4': { tier: 'T1', c: 0.95 },
  'clinical phase 3': { tier: 'T1', c: 0.85 },
  'clinical phase 2': { tier: 'T2', c: 0.65 },
  'clinical phase 1': { tier: 'T3', c: 0.45 },
};

export function priorFor(evidenceType) {
  const p = EDGE_PRIORS[evidenceType];
  if (!p) throw new Error(`unknown evidence type: ${evidenceType}`);
  return p;
}

// 路径桶 = 最弱边 tier；分数 = 各边先验乘积
export function scorePath(evidenceTypes) {
  if (!Array.isArray(evidenceTypes) || evidenceTypes.length === 0) {
    throw new Error('scorePath requires a non-empty array of evidence types');
  }
  let worst = 'T1';
  let score = 1;
  for (const et of evidenceTypes) {
    const { tier, c } = priorFor(et);
    if (TIER_ORDER[tier] > TIER_ORDER[worst]) worst = tier;
    score *= c;
  }
  return { bucket: worst, score };
}

// 字典序：桶优先（T1 最强），桶内分数降序
export function comparePaths(a, b) {
  const ta = TIER_ORDER[a.bucket];
  const tb = TIER_ORDER[b.bucket];
  if (ta !== tb) return ta - tb;
  if (a.score !== b.score) return b.score - a.score;
  return 0;
}

// ---------- 纯逻辑：证据跨度校验 ----------
function normalizeWs(s) {
  return String(s).replace(/\s+/g, ' ').trim();
}

export function verifyEvidenceSpan(span, chunkText) {
  if (typeof span !== 'string' || typeof chunkText !== 'string') {
    throw new Error('verifyEvidenceSpan requires two strings');
  }
  const s = normalizeWs(span);
  if (s.length === 0) return { ok: false, reason: 'empty evidence span' };
  const hay = normalizeWs(chunkText);
  if (hay.includes(s)) return { ok: true };
  return { ok: false, reason: 'hallucinated evidence' };
}

// ---------- 纯逻辑：generate-then-verify 精确匹配 ----------
function normalizeName(s) {
  return String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// 只接受 tolerant exact match；模糊命中一律拒绝
export function verifyOntologyName(proposedName, candidates) {
  if (typeof proposedName !== 'string' || !Array.isArray(candidates)) {
    throw new Error('verifyOntologyName requires a name and a candidate array');
  }
  const target = normalizeName(proposedName);
  if (target.length === 0) return { ok: false, reason: 'empty name' };
  for (const cand of candidates) {
    if (cand && typeof cand.name === 'string' && normalizeName(cand.name) === target) {
      return { ok: true, code: cand.code, name: cand.name };
    }
  }
  return { ok: false, reason: 'no exact match' };
}

// ---------- 纯逻辑：幂等状态机 ----------
const TERMINAL_STATUSES = new Set(['ok', 'skipped', 'failed']);

export function shouldProcess(node, { retryMisses = false, forceRelink = false } = {}) {
  if (!node || typeof node !== 'object') throw new Error('shouldProcess requires a node');
  const status = node.status;
  if (status === undefined || status === null) return true;
  if (retryMisses && (status === 'error' || status === 'no_match')) return true;
  if (forceRelink && TERMINAL_STATUSES.has(status)) return true;
  return false;
}

export function shouldDeleteEdge(edge, { forceRelink = false } = {}) {
  if (!edge || typeof edge !== 'object') throw new Error('shouldDeleteEdge requires an edge');
  if (!forceRelink) return false;
  return TERMINAL_STATUSES.has(edge.status);
}

// 合并：同 (canonical name, canonical part) 折叠到 keeper（度数高者，字母序 tiebreak）
export function mergeSources(sources) {
  if (!Array.isArray(sources)) throw new Error('mergeSources requires an array');
  const groups = new Map();
  for (const s of sources) {
    if (!s || typeof s.canonicalName !== 'string' || typeof s.canonicalPart !== 'string') {
      throw new Error('source requires canonicalName and canonicalPart');
    }
    const key = `${normalizeName(s.canonicalName)}|${normalizeName(s.canonicalPart)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const keepers = [];
  const archived = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      keepers.push(group[0]);
      continue;
    }
    const sorted = [...group].sort((a, b) => {
      const da = a.degree ?? 0;
      const db = b.degree ?? 0;
      if (da !== db) return db - da;
      return String(a.name).localeCompare(String(b.name));
    });
    const keeper = sorted[0];
    keepers.push(keeper);
    for (const other of sorted.slice(1)) {
      archived.push({ name: other.name, reason: `merged into:${keeper.name}` });
    }
  }
  return { keepers, archived };
}

// ---------- 纯逻辑：Discovery 提名排序 ----------
export function rankCandidates(candidates) {
  if (!Array.isArray(candidates)) throw new Error('rankCandidates requires an array');
  const scored = candidates.map((c) => {
    if (!c || typeof c !== 'object') throw new Error('candidate must be an object');
    const hasLoop = Boolean(c.hasLoopClosure);
    const bucket = hasLoop ? c.forwardBucket ?? 'T4' : 'T4';
    return {
      ...c,
      _hasLoop: hasLoop,
      _bucketRank: hasLoop ? TIER_ORDER[bucket] ?? 4 : 5,
      _sources: c.uniqueSources ?? 0,
      _maladies: c.uniqueMaladies ?? 0,
      _score: c.forwardMaxScore ?? 0,
    };
  });
  scored.sort((a, b) => {
    if (a._hasLoop !== b._hasLoop) return a._hasLoop ? -1 : 1;
    if (a._bucketRank !== b._bucketRank) return a._bucketRank - b._bucketRank;
    if (a._sources !== b._sources) return b._sources - a._sources;
    if (a._maladies !== b._maladies) return b._maladies - a._maladies;
    if (a._score !== b._score) return b._score - a._score;
    return 0;
  });
  return scored.map(({ _hasLoop, _bucketRank, _sources, _maladies, _score, ...rest }) => rest);
}

// ---------- 纯逻辑：阶段计划 ----------
export const ASSEMBLY_STAGES = [
  { id: 'extraction', deps: [], deterministic: false },
  { id: 'auditor', deps: ['extraction'], deterministic: true },
  { id: 'malady-disease', deps: ['auditor'], deterministic: false },
  { id: 'source-compound', deps: ['auditor'], deterministic: false },
  { id: 'compound-target', deps: ['source-compound'], deterministic: false },
  { id: 'target-disease', deps: ['compound-target'], deterministic: false },
  { id: 'reviewer', deps: ['malady-disease', 'target-disease'], deterministic: false },
];

export function planStages(stages = ASSEMBLY_STAGES) {
  if (!Array.isArray(stages)) throw new Error('planStages requires an array');
  const byId = new Map();
  for (const s of stages) {
    if (!s || typeof s.id !== 'string') throw new Error('stage requires an id');
    if (byId.has(s.id)) throw new Error(`duplicate stage id: ${s.id}`);
    byId.set(s.id, s);
  }
  for (const s of stages) {
    for (const d of s.deps ?? []) {
      if (!byId.has(d)) throw new Error(`unknown dependency ${d} for stage ${s.id}`);
    }
  }
  const done = new Set();
  const order = [];
  let progress = true;
  while (progress) {
    progress = false;
    for (const s of stages) {
      if (done.has(s.id)) continue;
      const deps = s.deps ?? [];
      if (deps.every((d) => done.has(d))) {
        done.add(s.id);
        order.push(s.id);
        progress = true;
      }
    }
  }
  if (order.length !== stages.length) throw new Error('cyclic stage dependency');
  return order;
}

// ---------- 执行消费者：阶段驱动 ----------
export const STAGE_IDS = Object.freeze(ASSEMBLY_STAGES.map((s) => s.id));

const STAGE_INSTRUCTIONS = {
  extraction:
    'Role: extraction stage. From the canonical chunk, extract traditional-use sources (materia medica entries), maladies, preparations and candidate edges. Every edge needs an evidenceSpan copied verbatim from the chunk. Never emit ontology codes, database identifiers or confidence scores.',
  auditor:
    'Role: auditor stage. Propose canonical source names and canonical parts for the extracted sources. Names only, never codes. Deterministic jobs then merge duplicates and verify every evidence span verbatim; failures are soft-archived, never deleted.',
  'malady-disease':
    'Role: malady-disease stage. Emit one canonical disease name per extracted malady. Ontology codes are recovered downstream by tolerant exact match, so never print a code and never guess one.',
  'source-compound':
    'Role: source-compound stage. For every verified source, emit the chemical compounds it is known for, using canonical compound names and naming the source each compound came from.',
  'compound-target':
    'Role: compound-target stage. For every compound emit protein targets with an evidenceType taken from the declared evidence vocabulary. Never invent an evidence type: a path is only as strong as its weakest edge, and unknown evidence types abort the stage.',
  'target-disease':
    'Role: target-disease stage. Emit target-disease associations with an evidenceType from the declared vocabulary so that paths can be scored by their weakest edge and ranked deterministically.',
  reviewer:
    'Role: reviewer stage. Review the ranked candidate paths and approve only paths whose evidence survived verification. Candidates without any verified path are soft-archived, never deleted.',
};

function extractJsonObject(text) {
  const raw = typeof text === 'string' ? text : '';
  const start = raw.indexOf('{');
  if (start < 0) throw new Error('stage output has no JSON object');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return JSON.parse(raw.slice(start, i + 1));
    }
  }
  throw new Error('stage output JSON object is unterminated');
}

function toArray(value, label) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value;
}

function reqStr(value, label) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label} must be a non-empty string`);
  return value.trim();
}

function numOr(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function buildPrompt(stage, payload = {}) {
  const parts = [`DeepRoot assembly stage: ${stage}.`, STAGE_INSTRUCTIONS[stage] ?? 'Reply with one JSON object.'];
  if (payload.corpus) parts.push(`Canonical chunk (verbatim):\n<<<\n${payload.corpus}\n>>>`);
  if (payload.context !== undefined) parts.push(`Upstream records (JSON):\n${JSON.stringify(payload.context)}`);
  if (Array.isArray(payload.candidates) && payload.candidates.length > 0) {
    parts.push(
      `Ontology candidate names supplied by the caller (JSON):\n${JSON.stringify(
        payload.candidates.map((c) => ({ name: c?.name })),
      )}`,
    );
  }
  parts.push('Reply with exactly one JSON object and no prose.');
  return parts.join('\n\n');
}

function downstreamOf(stageId) {
  const out = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const stage of ASSEMBLY_STAGES) {
      if (out.has(stage.id) || stage.id === stageId) continue;
      if ((stage.deps ?? []).some((d) => d === stageId || out.has(d))) {
        out.add(stage.id);
        changed = true;
      }
    }
  }
  return [...out];
}

/**
 * Build one pipeline instance.
 *
 * `spawnStage({ stage, prompt, signal })` must return the raw text of a real
 * model turn for that stage. The plugin supplies an implementation that creates
 * a DSH child agent and reads its assistant output; tests supply a scripted one.
 * Without an executor `run()` refuses to invent stage output.
 */
export function createPipeline({ spawnStage } = {}) {
  const nodes = new Map();
  const archived = [];
  const unverified = [];
  const data = {
    sources: [],
    maladies: [],
    preparations: [],
    edges: [],
    compounds: [],
    targets: [],
    paths: [],
    mappings: [],
    approved: [],
    ranking: [],
  };
  let lastRun = null;

  for (const stage of ASSEMBLY_STAGES) {
    nodes.set(stage.id, {
      id: stage.id,
      deps: [...(stage.deps ?? [])],
      status: null,
      attempts: 0,
      lastError: null,
      summary: null,
    });
  }

  function stageNode(id) {
    const node = nodes.get(id);
    if (!node) throw new Error(`unknown stage: ${id}`);
    return node;
  }

  // 进度字段先写，状态最后写：中途失败时 status 仍为 null，重跑可安全重入
  function recordProgress(id, patch) {
    Object.assign(stageNode(id), patch);
  }

  function stampStatus(id, status) {
    stageNode(id).status = status;
  }

  function safeSpawn(payload) {
    if (typeof spawnStage !== 'function') {
      throw new Error('deeproot pipeline run requires a stage executor');
    }
    return spawnStage(payload);
  }

  async function runExtraction({ corpus, signal }) {
    const raw = await safeSpawn({ stage: 'extraction', prompt: buildPrompt('extraction', { corpus }), signal });
    const parsed = extractJsonObject(raw);
    const sources = toArray(parsed.sources, 'sources').map((s, i) => ({
      name: reqStr(s?.name, `sources[${i}].name`),
      part: typeof s?.part === 'string' && s.part.trim() !== '' ? s.part.trim() : 'herb',
      degree: numOr(s?.degree, 0),
    }));
    if (sources.length === 0) throw new Error('extraction produced no sources');
    data.sources = sources;
    data.maladies = toArray(parsed.maladies, 'maladies').map((m, i) => ({ name: reqStr(m?.name, `maladies[${i}].name`) }));
    data.preparations = toArray(parsed.preparations, 'preparations').map((p) => ({
      name: typeof p?.name === 'string' ? p.name : '',
      source: typeof p?.source === 'string' ? p.source : '',
    }));
    data.edges = toArray(parsed.edges, 'edges').map((e, i) => ({
      id: typeof e?.id === 'string' && e.id !== '' ? e.id : `edge-${i + 1}`,
      type: typeof e?.type === 'string' ? e.type : 'TREATS TRADITIONALLY',
      source: reqStr(e?.source, `edges[${i}].source`),
      malady: reqStr(e?.malady, `edges[${i}].malady`),
      evidenceSpan: typeof e?.evidenceSpan === 'string' ? e.evidenceSpan : '',
      verified: false,
    }));
    return {
      summary: {
        sources: data.sources.length,
        maladies: data.maladies.length,
        edges: data.edges.length,
      },
    };
  }

  // 确定性为主：合并同义来源 + 逐条核验 verbatim 证据跨度
  async function runAuditor({ corpus, signal }) {
    const raw = await safeSpawn({
      stage: 'auditor',
      prompt: buildPrompt('auditor', {
        corpus,
        context: { sources: data.sources, edges: data.edges.map(({ evidenceSpan, ...rest }) => rest) },
      }),
      signal,
    });
    const parsed = extractJsonObject(raw);
    const proposals = new Map();
    for (const p of toArray(parsed.canonical, 'canonical')) {
      if (typeof p?.name !== 'string') continue;
      proposals.set(normalizeName(p.name), p);
    }
    for (const source of data.sources) {
      const proposal = proposals.get(normalizeName(source.name));
      if (proposal && typeof proposal.canonicalName === 'string' && proposal.canonicalName.trim() !== '') {
        source.canonicalName = proposal.canonicalName.trim();
      }
      if (proposal && typeof proposal.canonicalPart === 'string' && proposal.canonicalPart.trim() !== '') {
        source.canonicalPart = proposal.canonicalPart.trim();
      }
      if (!source.canonicalName) source.canonicalName = source.name;
      if (!source.canonicalPart) source.canonicalPart = source.part;
    }
    const merged = mergeSources(data.sources);
    const repointed = new Map();
    for (const other of merged.archived) {
      archived.push({ kind: 'source', name: other.name, reason: other.reason });
      repointed.set(normalizeName(other.name), other.reason.replace(/^merged into:/, ''));
    }
    data.sources = merged.keepers;
    const kept = [];
    for (const edge of data.edges) {
      const verdict = verifyEvidenceSpan(edge.evidenceSpan, corpus);
      if (!verdict.ok) {
        archived.push({ kind: 'edge', id: edge.id, source: edge.source, malady: edge.malady, reason: verdict.reason });
        continue;
      }
      const keeperName = repointed.get(normalizeName(edge.source));
      kept.push({ ...edge, source: keeperName ?? edge.source, verified: true });
    }
    data.edges = kept;
    if (kept.length === 0) {
      return { status: 'no_match', error: 'no edge survived verbatim evidence-span verification', summary: { keptEdges: 0 } };
    }
    for (const source of data.sources) {
      source.degree = kept.filter((e) => normalizeName(e.source) === normalizeName(source.canonicalName)).length;
    }
    return { summary: { sources: data.sources.length, keptEdges: kept.length, archived: archived.length } };
  }

  async function runMaladyDisease({ candidates, signal }) {
    const raw = await safeSpawn({
      stage: 'malady-disease',
      prompt: buildPrompt('malady-disease', { context: { maladies: data.maladies }, candidates }),
      signal,
    });
    const parsed = extractJsonObject(raw);
    const mappings = [];
    for (const m of toArray(parsed.mappings, 'mappings')) {
      const proposedName = reqStr(m?.proposedName, 'mappings[].proposedName');
      const verdict = verifyOntologyName(proposedName, candidates ?? []);
      const record = {
        malady: typeof m?.malady === 'string' ? m.malady : '',
        proposedName,
        status: verdict.ok ? 'ok' : 'no_match',
        code: verdict.ok ? verdict.code : null,
        reason: verdict.ok ? null : verdict.reason,
      };
      if (
        !verdict.ok &&
        !unverified.some((u) => u.proposedName === record.proposedName && u.malady === record.malady)
      ) {
        unverified.push(record);
      }
      mappings.push(record);
    }
    data.mappings = mappings;
    const matched = mappings.filter((m) => m.status === 'ok');
    if (mappings.length === 0) {
      return { status: 'no_match', error: 'no malady mapping proposed', summary: { mappings: 0 } };
    }
    if (matched.length === 0) {
      return {
        status: 'no_match',
        error: 'no proposed name had a tolerant exact match in the supplied candidates',
        summary: { mappings: mappings.length, matched: 0 },
      };
    }
    return { summary: { mappings: mappings.length, matched: matched.length } };
  }

  async function runSourceCompound({ signal }) {
    const raw = await safeSpawn({
      stage: 'source-compound',
      prompt: buildPrompt('source-compound', { context: { sources: data.sources } }),
      signal,
    });
    const parsed = extractJsonObject(raw);
    const compounds = [];
    for (const c of toArray(parsed.compounds, 'compounds')) {
      const name = reqStr(c?.name, 'compounds[].name');
      const sourceName = reqStr(c?.source, 'compounds[].source');
      const link = data.sources.find(
        (s) => normalizeName(s.canonicalName) === normalizeName(sourceName) || normalizeName(s.name) === normalizeName(sourceName),
      );
      if (!link) continue;
      compounds.push({ source: link.canonicalName, name });
    }
    data.compounds = compounds;
    if (compounds.length === 0) {
      return { status: 'no_match', error: 'no compound attributed to a verified source', summary: { compounds: 0 } };
    }
    return { summary: { compounds: compounds.length } };
  }

  async function runCompoundTarget({ signal }) {
    const raw = await safeSpawn({
      stage: 'compound-target',
      prompt: buildPrompt('compound-target', { context: { compounds: data.compounds } }),
      signal,
    });
    const parsed = extractJsonObject(raw);
    const targets = [];
    for (const t of toArray(parsed.targets, 'targets')) {
      const compoundName = reqStr(t?.compound, 'targets[].compound');
      const target = reqStr(t?.target, 'targets[].target');
      const evidenceType = reqStr(t?.evidenceType, 'targets[].evidenceType');
      priorFor(evidenceType);
      const link = data.compounds.find((c) => normalizeName(c.name) === normalizeName(compoundName));
      if (!link) continue;
      targets.push({ compound: link.name, source: link.source, target, evidenceType });
    }
    data.targets = targets;
    if (targets.length === 0) {
      return { status: 'no_match', error: 'no target linked to an extracted compound', summary: { targets: 0 } };
    }
    return { summary: { targets: targets.length } };
  }

  async function runTargetDisease({ signal }) {
    const raw = await safeSpawn({
      stage: 'target-disease',
      prompt: buildPrompt('target-disease', { context: { targets: data.targets } }),
      signal,
    });
    const parsed = extractJsonObject(raw);
    const paths = [];
    for (const a of toArray(parsed.associations, 'associations')) {
      const target = reqStr(a?.target, 'associations[].target');
      const disease = reqStr(a?.disease, 'associations[].disease');
      const evidenceType = reqStr(a?.evidenceType, 'associations[].evidenceType');
      priorFor(evidenceType);
      for (const link of data.targets) {
        if (normalizeName(link.target) !== normalizeName(target)) continue;
        const scored = scorePath([link.evidenceType, evidenceType]);
        paths.push({
          compound: link.compound,
          source: link.source,
          target,
          disease,
          bucket: scored.bucket,
          score: scored.score,
          evidenceTypes: [link.evidenceType, evidenceType],
        });
      }
    }
    if (paths.length === 0) {
      return { status: 'no_match', error: 'no scored path from the emitted associations', summary: { paths: 0 } };
    }
    paths.sort(comparePaths);
    data.paths = paths;
    return { summary: { paths: paths.length, best: { bucket: paths[0].bucket, score: paths[0].score } } };
  }

  async function runReviewer({ signal }) {
    const raw = await safeSpawn({
      stage: 'reviewer',
      prompt: buildPrompt('reviewer', {
        context: { paths: data.paths.slice(0, 10), mappings: data.mappings },
      }),
      signal,
    });
    const parsed = extractJsonObject(raw);
    const approved = toArray(parsed.approved, 'approved')
      .map((x) => (typeof x === 'string' ? x : typeof x?.path === 'string' ? x.path : typeof x?.disease === 'string' ? x.disease : ''))
      .filter((x) => x !== '');
    data.approved = approved;
    // 确定性收尾：无存活路径的化合物软归档（不删除），再做确定性提名排序
    for (const c of data.compounds) {
      if (!data.paths.some((p) => normalizeName(p.compound) === normalizeName(c.name))) {
        archived.push({ kind: 'compound', name: c.name, reason: 'no verified path' });
      }
    }
    data.ranking = rankCandidates(
      data.compounds.map((c) => {
        const own = data.paths.filter((p) => normalizeName(p.compound) === normalizeName(c.name));
        const best = [...own].sort(comparePaths)[0];
        return {
          name: c.name,
          hasLoopClosure: own.length > 0,
          forwardBucket: best ? best.bucket : 'T4',
          forwardMaxScore: best ? best.score : 0,
          uniqueSources: new Set(own.map((p) => p.source)).size,
          uniqueMaladies: new Set(own.map((p) => p.disease)).size,
        };
      }),
    );
    return { summary: { approved: approved.length, ranked: data.ranking.length, archived: archived.length } };
  }

  const stageRunners = {
    extraction: runExtraction,
    auditor: runAuditor,
    'malady-disease': runMaladyDisease,
    'source-compound': runSourceCompound,
    'compound-target': runCompoundTarget,
    'target-disease': runTargetDisease,
    reviewer: runReviewer,
  };

  function blockers(id) {
    return stageNode(id).deps.filter((d) => {
      const s = stageNode(d).status;
      return s !== 'ok' && s !== 'skipped';
    });
  }

  function status() {
    return [...nodes.values()].map((n) => ({
      id: n.id,
      status: n.status,
      attempts: n.attempts,
      deps: [...n.deps],
      lastError: n.lastError,
      summary: n.summary,
    }));
  }

  function plan() {
    return planStages();
  }

  // 力重链：终态阶段先删边（shouldDeleteEdge），再由 shouldProcess 选中重跑
  function relink({ stages = ['reviewer'] } = {}) {
    const relinked = [];
    const deleted = [];
    for (const id of stages) {
      const node = stageNode(id);
      if (!shouldProcess({ status: node.status }, { forceRelink: true, retryMisses: true })) continue;
      if (shouldDeleteEdge({ status: node.status }, { forceRelink: true })) deleted.push(id);
      for (const downstream of downstreamOf(id)) {
        recordProgress(downstream, { status: null, attempts: 0, lastError: null, summary: null });
      }
      recordProgress(id, { status: null, attempts: 0, lastError: null, summary: null });
      relinked.push(id);
    }
    return { relinked, deleted };
  }

  async function run({ corpus = '', candidates = [], maxRetries = 1, signal } = {}) {
    if (typeof corpus !== 'string' || corpus.trim() === '') {
      throw new Error('pipeline run requires a non-empty corpus chunk');
    }
    const order = planStages();
    const ran = [];
    let stopped = '';
    for (const stageId of order) {
      const node = stageNode(stageId);
      const blocked = blockers(stageId);
      if (blocked.length > 0) {
        recordProgress(stageId, { lastError: `blocked by ${blocked.join(', ')}` });
        ran.push({ stage: stageId, attempt: 0, status: 'blocked', blockedBy: blocked });
        continue;
      }
      if (!shouldProcess(node, { retryMisses: maxRetries > 0 })) {
        ran.push({ stage: stageId, attempt: node.attempts, status: 'cached' });
        continue;
      }
      let attempt = 0;
      let stageStop = '';
      while (stageStop === '') {
        if (signal && signal.aborted) {
          stageStop = 'aborted';
          break;
        }
        attempt += 1;
        recordProgress(stageId, { attempts: attempt, lastError: null });
        let outcome;
        try {
          outcome = await stageRunners[stageId]({ corpus, candidates, signal });
        } catch (err) {
          outcome = { status: 'error', error: err && err.message ? err.message : String(err) };
        }
        const stageStatus = typeof outcome?.status === 'string' ? outcome.status : 'ok';
        recordProgress(stageId, {
          summary: outcome?.summary ?? null,
          lastError: outcome?.error ?? null,
        });
        if (stageStatus === 'ok') {
          stampStatus(stageId, 'ok');
          ran.push({ stage: stageId, attempt, status: 'ok' });
          break;
        }
        stampStatus(stageId, stageStatus);
        ran.push({ stage: stageId, attempt, status: stageStatus, error: outcome?.error ?? null });
        const canRetry = attempt <= maxRetries && shouldProcess(stageNode(stageId), { retryMisses: true }) && !(signal && signal.aborted);
        if (!canRetry) stageStop = `${stageId}:${stageStatus}`;
      }
      if (stageStop === 'aborted') {
        stopped = 'aborted';
        break;
      }
      if (stageStop !== '') {
        stopped = stageStop;
        break;
      }
    }
    if (stopped === '') stopped = 'completed';
    lastRun = {
      stopped,
      stages: status(),
      archived: [...archived],
      unverified: [...unverified],
      mappings: data.mappings,
      paths: data.paths.slice(0, 5),
      approved: data.approved,
      ranking: data.ranking,
    };
    return { stopped, ran, stages: status(), detail: lastRun };
  }

  return {
    plan,
    status,
    relink,
    run,
    data,
    lastRun: () => lastRun,
  };
}

// ---------- DSH 集成：真实子 agent 执行器 ----------
const spawnedSessions = new Set();

function createStageSpawner(ctx, parentAgent) {
  const parentOptions =
    parentAgent && typeof parentAgent === 'object' && parentAgent.options && typeof parentAgent.options === 'object'
      ? parentAgent.options
      : {};
  const cwd =
    parentAgent && parentAgent.session && parentAgent.session.header && typeof parentAgent.session.header.cwd === 'string'
      ? parentAgent.session.header.cwd
      : process.cwd();
  const depth = Number.isFinite(parentOptions.subagentDepth) ? parentOptions.subagentDepth + 1 : 1;

  return async function spawnStage({ stage, prompt, signal }) {
    const agents = ctx.reflect.get('agents', false);
    if (!agents || typeof agents.create !== 'function') {
      throw new Error(`deeproot-pipeline: agent registry unavailable, cannot execute stage ${stage}`);
    }
    const sessionId = randomUUID();
    spawnedSessions.add(sessionId);
    const handle = await agents.create({
      sessionId,
      meta: { cwd },
      agentOptions: { ...parentOptions, subagentDepth: depth },
      signal,
    });
    try {
      handle.agent.followup({
        id: `deeproot-${stage}-${randomUUID()}`,
        role: 'user',
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      });
      await handle.agent.whenIdle();
      const events = handle.agent.session.events ?? [];
      let text = '';
      for (const event of events) {
        if (event && event.type === 'assistant/message') {
          const blocks = event.data && event.data.message ? event.data.message.content : [];
          const chunk = (Array.isArray(blocks) ? blocks : [])
            .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text)
            .join('\n');
          if (chunk !== '') text = chunk;
        }
      }
      if (text === '') throw new Error(`stage ${stage} produced no assistant text`);
      return text;
    } finally {
      spawnedSessions.delete(sessionId);
      if (typeof handle.dispose === 'function') await handle.dispose();
    }
  };
}

export const name = PREFIX;
export const inject = ['systemPrompt', 'tools', 'agents'];

export function apply(ctx, config = {}) {
  const service = {
    scorePath,
    comparePaths,
    verifyEvidenceSpan,
    verifyOntologyName,
    shouldProcess,
    shouldDeleteEdge,
    mergeSources,
    rankCandidates,
    planStages,
    priorFor,
  };

  ctx.provide(`${PREFIX}`, service);

  ctx.systemPrompt.section({
    name: `${PREFIX}-protocol`,
    order: 40,
    text: [
      'DeepRoot-style staged pipeline protocol (adapted, not a full paper reproduction):',
      '1. Run stages in dependency order: extraction -> auditor -> {malady-disease, source-compound} -> compound-target -> target-disease -> reviewer.',
      '2. Every extracted edge must carry a verbatim evidence span; spans failing whitespace-normalized substring verification are soft-archived, never deleted.',
      '3. Ontology codes are never trusted from a model: models emit canonical names only, codes are recovered by tolerant exact match downstream.',
      '4. Writes are idempotent; status fields are written last; re-runs select only nodes with status IS NULL unless retry/force-relink is requested.',
      '5. Path scoring is weakest-link: bucket = min tier over edges, tiebreak = product of edge priors; Discovery ranking is deterministic (no LLM).',
    ].join('\n'),
  });

  // 一个调用 agent 一条流水线；plan/status/relink 不需要 agent，run 需要
  const pipelines = new Map();
  function pipelineFor(exec) {
    const key =
      exec && exec.agent && exec.agent.session && typeof exec.agent.session.id === 'string'
        ? exec.agent.session.id
        : 'standalone';
    if (!pipelines.has(key)) {
      pipelines.set(key, createPipeline({ spawnStage: createStageSpawner(ctx, exec ? exec.agent : undefined) }));
    }
    return pipelines.get(key);
  }

  ctx.tools.register({
    name: 'deeproot_pipeline',
    description:
      'Drive the DeepRoot staged assembly pipeline. action=plan returns the dependency-ordered stage plan; action=status returns the recorded per-stage state; action=run executes the stages in that order with verbatim evidence-span verification, tolerant exact-match code recovery and deterministic weakest-edge path scoring; action=relink force-relinks a terminal stage so its branch re-executes.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['plan', 'status', 'run', 'relink'],
        description: 'plan | status | run | relink',
      },
      corpus: {
        type: 'string',
        description: 'Verbatim source chunk the extraction stage must quote. Required for action=run.',
      },
      candidates: {
        type: 'array',
        description: 'Ontology candidate entries ({name, code}) supplied by the caller. Codes are never taken from a model.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', required: true },
            code: { type: 'string', required: true },
          },
        },
      },
      stages: {
        type: 'array',
        description: 'Stage ids to force-relink (action=relink).',
        items: { type: 'string' },
      },
      maxRetries: {
        type: 'integer',
        description: 'Extra attempts per stage for retryable misses (default 1, max 3).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          action: { type: 'string' },
          summary: { type: 'string' },
          stopped: { type: 'string' },
          plan: { type: 'array', items: { type: 'string' } },
          stages: { type: 'array', items: { type: 'object' } },
          detail: { type: 'string' },
        },
        required: ['action', 'summary', 'stopped', 'plan', 'stages', 'detail'],
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: `${value.summary}\nstopped: ${value.stopped}\nplan: ${value.plan.join(' -> ')}\n${value.detail}`,
        },
      ],
    },
    async execute(args, exec) {
      const action = typeof args?.action === 'string' ? args.action : 'status';
      const pipeline = pipelineFor(exec);
      const maxRetries = Number.isInteger(args?.maxRetries) ? Math.max(0, Math.min(3, args.maxRetries)) : 1;
      const plan = pipeline.plan();
      if (action === 'plan') {
        return {
          action,
          summary: `DeepRoot plan: ${plan.join(' -> ')}`,
          stopped: '',
          plan,
          stages: pipeline.status(),
          detail: JSON.stringify({ plan, stages: pipeline.status() }, null, 2),
        };
      }
      if (action === 'status') {
        const stages = pipeline.status();
        const done = stages.filter((s) => s.status === 'ok').length;
        return {
          action,
          summary: `DeepRoot status: ${done}/${stages.length} stages ok`,
          stopped: '',
          plan,
          stages,
          detail: JSON.stringify({ plan, stages }, null, 2),
        };
      }
      if (action === 'relink') {
        const requested = Array.isArray(args?.stages) ? args.stages.filter((s) => typeof s === 'string') : ['reviewer'];
        const result = pipeline.relink({ stages: requested.length > 0 ? requested : ['reviewer'] });
        return {
          action,
          summary: `DeepRoot relink: ${result.relinked.length === 0 ? 'nothing to relink' : `reset ${result.relinked.join(', ')}`}`,
          stopped: '',
          plan,
          stages: pipeline.status(),
          detail: JSON.stringify(result, null, 2),
        };
      }
      if (action !== 'run') throw new Error(`unknown deeproot_pipeline action: ${action}`);
      if (!exec || !exec.agent) throw new Error('deeproot_pipeline action=run requires an owning agent session');
      if (spawnedSessions.size > 0) throw new Error('deeproot_pipeline: refusing to nest pipeline runs inside pipeline stages');
      const candidates = Array.isArray(args?.candidates)
        ? args.candidates.filter((c) => c && typeof c.name === 'string' && typeof c.code === 'string')
        : [];
      const result = await pipeline.run({
        corpus: typeof args?.corpus === 'string' ? args.corpus : '',
        candidates,
        maxRetries,
        signal: exec.signal,
      });
      const okCount = result.stages.filter((s) => s.status === 'ok').length;
      return {
        action,
        summary: `DeepRoot run ${result.stopped}: ${okCount}/${result.stages.length} stages ok, ${result.ran.length} attempts recorded`,
        stopped: result.stopped,
        plan,
        stages: result.stages,
        detail: JSON.stringify(result, null, 2),
      };
    },
  });
}

export default { name, inject, apply };