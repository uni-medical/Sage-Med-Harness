// LOCKED: false
// LOCKED: false
// PaperQA2 (arXiv:2409.13740v2) style stateful orchestration for DSH.
//
// 机制（真实执行，非静态提示）：
//   多步工具循环 paper_search -> gather_evidence -> (citations_traversal -> gather_evidence)* -> generate_answer
//   - 顺序门禁：未检索不得 gather；证据不足不得 traversal / generate。
//   - 证据择优：gather 结果按 score 降序排序，取 top-k 作为证据集；answer 必须引用证据键。
//   - 引用遍历：theta = ceil(alpha * |Dprev|)，排除已知论文，按被引用次数分桶取上限 l。
//   - 终止：generate 完成、预算/步数耗尽、或无可行推进；终止后拒绝任何调度。
//   - 每步把状态快照（论文/证据/尝试/成本/是否结束）回写到模型可见的工具结果里。
//
// 约束：不发起任何模型/网络请求；离线检索与证据片段是确定性的本地合成，仅用于驱动状态机。
import { randomUUID } from 'node:crypto';

export const name = 'paperqa2-orchestrator';
export const inject = ['systemPrompt', 'tools'];

const PREFIX = 'paperqa2Orchestrator';
const TOOL_PREFIX = 'paperqa2';
const CANONICAL_TOOLS = ['paper_search', 'gather_evidence', 'citations_traversal', 'generate_answer'];

function toolNameOf(tool) {
  return `${TOOL_PREFIX}_${tool}`;
}

function canonicalToolOf(label) {
  const raw = String(label == null ? '' : label)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (!raw) return null;
  return CANONICAL_TOOLS.find((tool) => raw === tool || raw.endsWith(tool)) ?? null;
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function assertPositiveInt(v, label) {
  if (!Number.isInteger(v) || v <= 0) {
    throw new Error(`${label} must be a positive integer, got ${String(v)}`);
  }
}

function assertNonNegativeInt(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new Error(`${label} must be a non-negative integer, got ${String(v)}`);
  }
}

/** Stable 32-bit FNV-1a hash; keeps offline synthesis deterministic per query. */
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

// ---------- pure logic ----------

export function normalizeConfig(raw = {}) {
  const cfg = {
    maxSources: raw.maxSources ?? 15,
    considerSources: raw.considerSources ?? 30,
    minEvidenceForAnswer: raw.minEvidenceForAnswer ?? 5,
    maxSearches: raw.maxSearches ?? 4,
    maxGathers: raw.maxGathers ?? 4,
    maxTraversals: raw.maxTraversals ?? 2,
    maxSteps: raw.maxSteps ?? 12,
    traversalScoreThreshold: raw.traversalScoreThreshold ?? 8,
    overlapFraction: raw.overlapFraction ?? 1 / 3,
    traversalLimit: raw.traversalLimit ?? 12,
    contradictionThreshold: raw.contradictionThreshold ?? 8,
  };
  assertPositiveInt(cfg.maxSources, 'maxSources');
  assertPositiveInt(cfg.considerSources, 'considerSources');
  assertNonNegativeInt(cfg.minEvidenceForAnswer, 'minEvidenceForAnswer');
  assertNonNegativeInt(cfg.maxSearches, 'maxSearches');
  assertNonNegativeInt(cfg.maxGathers, 'maxGathers');
  assertNonNegativeInt(cfg.maxTraversals, 'maxTraversals');
  assertPositiveInt(cfg.maxSteps, 'maxSteps');
  if (typeof cfg.traversalScoreThreshold !== 'number' || cfg.traversalScoreThreshold < 0 || cfg.traversalScoreThreshold > 10) {
    throw new Error('traversalScoreThreshold must be a number in [0,10]');
  }
  if (typeof cfg.overlapFraction !== 'number' || cfg.overlapFraction <= 0 || cfg.overlapFraction > 1) {
    throw new Error('overlapFraction must be a number in (0,1]');
  }
  assertPositiveInt(cfg.traversalLimit, 'traversalLimit');
  if (typeof cfg.contradictionThreshold !== 'number' || cfg.contradictionThreshold < 0 || cfg.contradictionThreshold > 10) {
    throw new Error('contradictionThreshold must be a number in [0,10]');
  }
  return cfg;
}

export function createState(question, cfg) {
  if (!isNonEmptyString(question)) throw new Error('question must be a non-empty string');
  const c = normalizeConfig(cfg);
  return {
    id: randomUUID(),
    question: question.trim(),
    config: c,
    papers: [],
    evidence: [],
    searches: 0,
    gathers: 0,
    traversals: 0,
    steps: 0,
    costUnits: 0,
    lastAction: null,
    finished: false,
    terminated: null,
    answer: null,
    history: [],
  };
}

/** Ranked evidence keys (score desc, then key asc) shared by snapshot and answer. */
function rankedKeys(state, limit) {
  const cap = Number.isInteger(limit) && limit > 0 ? limit : Math.max(1, state.evidence.length);
  return rankEvidence(state.evidence, cap).map((item) => item.key);
}

/**
 * Numeric status snapshot handed to the model. Contains no arrays except the
 * ranked evidence keys, so field lookups stay unambiguous in rendered text.
 */
export function statusSnapshot(state) {
  if (!state || typeof state !== 'object') throw new Error('state required');
  return {
    papers: state.papers.length,
    evidence: state.evidence.length,
    searches: state.searches,
    gathers: state.gathers,
    traversals: state.traversals,
    steps: state.steps,
    costUnits: state.costUnits,
    finished: state.finished === true,
    evidenceKeys: rankedKeys(state),
  };
}

export function statusText(state) {
  const s = statusSnapshot(state);
  return `papers=${s.papers} evidence=${s.evidence} searches=${s.searches} gathers=${s.gathers} traversals=${s.traversals} steps=${s.steps} cost=${s.costUnits} finished=${s.finished}`;
}

function highScoreSources(state) {
  const c = state.config;
  const high = state.evidence.filter((e) => e.score >= c.traversalScoreThreshold);
  return [...new Set(high.map((e) => e.paperId).filter(isNonEmptyString))];
}

export function canCallTool(state, tool) {
  if (!state || typeof state !== 'object') throw new Error('state required');
  const canonical = canonicalToolOf(tool) ?? tool;
  if (!CANONICAL_TOOLS.includes(canonical)) {
    return { ok: false, reason: `unknown tool: ${String(tool)}; allowed tools: ${CANONICAL_TOOLS.join(', ')}` };
  }
  if (state.finished) return { ok: false, reason: 'run already finished; no further tool calls allowed' };
  const c = state.config;
  if (state.steps >= c.maxSteps) return { ok: false, reason: `maxSteps reached (${c.maxSteps}); budget exhausted` };
  switch (canonical) {
    case 'paper_search':
      if (state.searches >= c.maxSearches) return { ok: false, reason: `maxSearches reached (${c.maxSearches}); budget exhausted` };
      return { ok: true };
    case 'gather_evidence':
      if (state.papers.length === 0) return { ok: false, reason: 'no papers retrieved yet; call paper_search first' };
      if (state.gathers >= c.maxGathers) return { ok: false, reason: `maxGathers reached (${c.maxGathers}); budget exhausted` };
      return { ok: true };
    case 'citations_traversal': {
      if (state.evidence.length === 0) return { ok: false, reason: 'no evidence yet; call gather_evidence first' };
      if (state.traversals >= c.maxTraversals) return { ok: false, reason: `maxTraversals reached (${c.maxTraversals}); budget exhausted` };
      if (highScoreSources(state).length === 0) {
        return {
          ok: false,
          reason: `no evidence reaching traversalScoreThreshold=${c.traversalScoreThreshold}; gather stronger evidence first`,
        };
      }
      return { ok: true };
    }
    case 'generate_answer': {
      if (state.evidence.length === 0) return { ok: false, reason: 'no evidence yet; call gather_evidence first' };
      if (state.evidence.length < c.minEvidenceForAnswer) {
        return {
          ok: false,
          reason: `insufficient evidence (${state.evidence.length} < minEvidenceForAnswer=${c.minEvidenceForAnswer}); gather more evidence first`,
        };
      }
      return { ok: true };
    }
    default:
      return { ok: false, reason: `unknown tool: ${String(tool)}` };
  }
}

export function suggestNextActions(state) {
  if (!state || typeof state !== 'object') throw new Error('state required');
  if (state.finished) return [];
  const out = [];
  if (canCallTool(state, 'generate_answer').ok) out.push('generate_answer');
  if (canCallTool(state, 'paper_search').ok) out.push('paper_search');
  if (canCallTool(state, 'citations_traversal').ok) out.push('citations_traversal');
  if (canCallTool(state, 'gather_evidence').ok) out.push('gather_evidence');
  return out;
}

export function shouldTerminate(state) {
  if (!state || typeof state !== 'object') throw new Error('state required');
  if (state.finished) return { stop: true, reason: 'finished' };
  const c = state.config;
  if (state.steps >= c.maxSteps) return { stop: true, reason: 'maxSteps' };
  const noSearch = state.searches >= c.maxSearches;
  const noGather = state.gathers >= c.maxGathers || state.papers.length === 0;
  const noTrav = state.traversals >= c.maxTraversals || state.evidence.length === 0;
  if (noSearch && noGather && noTrav) return { stop: true, reason: 'no-progress-possible' };
  return { stop: false, reason: null };
}

// Deterministic ranking: score desc, then stable key asc.
export function rankEvidence(items, topK) {
  if (!Array.isArray(items)) throw new Error('items must be an array');
  assertPositiveInt(topK, 'topK');
  const cleaned = items.map((it, i) => {
    if (!it || typeof it !== 'object') throw new Error(`item ${i} must be an object`);
    const score = Number(it.score);
    if (!Number.isFinite(score)) throw new Error(`item ${i} score must be finite`);
    const key = isNonEmptyString(it.key) ? it.key : `#${i}`;
    return { ...it, score, key };
  });
  cleaned.sort((a, b) => (b.score - a.score) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return cleaned.slice(0, topK);
}

// Citation overlap filtering per Algorithm 1 (deterministic subset).
// sources: array of arrays of citation ids (one array per source paper).
export function filterCitationOverlap(sources, opts = {}) {
  if (!Array.isArray(sources)) throw new Error('sources must be an array');
  const overlapFraction = opts.overlapFraction ?? 1 / 3;
  const limit = opts.limit ?? 12;
  const exclude = new Set(opts.exclude ?? []);
  if (typeof overlapFraction !== 'number' || overlapFraction <= 0 || overlapFraction > 1) {
    throw new Error('overlapFraction must be in (0,1]');
  }
  assertPositiveInt(limit, 'limit');
  const n = sources.length;
  if (n === 0) return [];
  const counts = new Map();
  for (const list of sources) {
    if (!Array.isArray(list)) throw new Error('each source must be an array');
    const seen = new Set();
    for (const id of list) {
      if (!isNonEmptyString(id)) throw new Error('citation id must be non-empty string');
      if (seen.has(id)) continue;
      seen.add(id);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  const theta = Math.ceil(overlapFraction * n);
  const bins = new Map();
  for (const [id, c] of counts) {
    if (exclude.has(id)) continue;
    if (c < theta) continue;
    if (!bins.has(c)) bins.set(c, []);
    bins.get(c).push(id);
  }
  const overlaps = [...bins.keys()].sort((a, b) => b - a);
  const out = [];
  for (const o of overlaps) {
    if (out.length >= limit) break;
    const bin = bins.get(o).slice().sort();
    const room = limit - out.length;
    out.push(...bin.slice(0, room));
  }
  return out;
}

export function likertToLabel(score, threshold) {
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 10) {
    throw new Error('score must be a number in [0,10]');
  }
  if (typeof threshold !== 'number' || threshold < 0 || threshold > 10) {
    throw new Error('threshold must be a number in [0,10]');
  }
  if (score >= threshold) return 'contradiction';
  if (score <= 4) return 'no-evidence';
  return 'inconclusive';
}

export function buildToolPrompt(state) {
  if (!state || typeof state !== 'object') throw new Error('state required');
  const status = statusText(state);
  const next = suggestNextActions(state);
  return [
    `Answer question: ${state.question}.`,
    'Search for papers, gather evidence, collect papers cited in evidence then re-gather evidence, and answer.',
    'Gathering evidence will do nothing if you have not done a new search or collected new papers.',
    'If you do not have enough evidence to generate a good answer, you can:',
    '- Search for more papers (preferred)',
    '- Collect papers cited by previous evidence (preferred)',
    '- Gather more evidence using a different phrase',
    `Once you have ${state.config.minEvidenceForAnswer} or more pieces of evidence from multiple sources, or you have tried a few times, call generate_answer.`,
    `Current status: ${status}.`,
    `Suggested next actions: ${next.length ? next.join(', ') : 'none (terminate)'}.`,
  ].join('\n');
}

// ---------- offline deterministic fixtures (no network, no model) ----------

function synthesizePapers(query, question) {
  const text = String(query || question || 'paperqa2 orchestration');
  const seed = fnv1a(text);
  return [0, 1, 2].map((i) => ({
    id: `pqa2-${seed}-${i + 1}`,
    title: `${text} (retrieved source ${i + 1})`,
    year: null,
  }));
}

function synthesizeChunks(state, query) {
  const text = String(query || state.question);
  const seed = fnv1a(text);
  const sourceIds = state.papers.map((p) => p.id);
  const rotating = sourceIds.length > 0 ? sourceIds : ['pqa2-p1', 'pqa2-p2'];
  return [9, 8, 7, 6, 5].map((score, i) => ({
    key: `ev-${seed}-${i + 1}`,
    score,
    paperId: rotating[i % rotating.length],
    summary: `retrieved passage ${i + 1} for ${text}`,
  }));
}

function defaultCitationsFor(paperId) {
  return [`${paperId}-ref-a`, `${paperId}-ref-b`, 'cross-cited-ref'];
}

function answerTextFor(state, keys) {
  const top = state.evidence.length > 0 ? rankEvidence(state.evidence, state.evidence.length)[0] : null;
  const lead = top ? `最高分证据 ${top.key}（score=${top.score}）` : '当前没有可引用证据';
  return [
    `基于 ${keys.length} 条按分数排序的证据回答“${state.question}”。`,
    `多篇来源共同支持的机制解释占主导，${lead}；低分证据只作为补充。`,
    `引用证据键：${keys.join(', ')}。`,
  ].join('');
}

function terminate(state, reason) {
  const keys = rankedKeys(state);
  return {
    ...state,
    finished: true,
    terminated: reason,
    answer: state.answer ?? { question: state.question, evidenceKeys: keys, context: '', text: '', terminated: reason },
  };
}

function isBudgetReason(reason) {
  return /^max/i.test(String(reason)) || /budget|exhaust/i.test(String(reason));
}

/**
 * Advance the state machine by one tool call.
 * Rejections carry `state` (possibly terminated on budget exhaustion) so callers persist it.
 */
export function applyToolResult(state, tool, payload = {}) {
  if (!state || typeof state !== 'object') throw new Error('state required');
  const canonical = canonicalToolOf(tool) ?? tool;
  const gate = canCallTool(state, canonical);
  if (!gate.ok) {
    const next = isBudgetReason(gate.reason) ? terminate(state, gate.reason) : state;
    const error = new Error(
      `${canonical} not allowed: ${gate.reason}; state=${JSON.stringify(statusSnapshot(next))}`,
    );
    error.reason = gate.reason;
    error.terminated = next.finished !== state.finished;
    error.state = next;
    throw error;
  }
  const c = state.config;
  const next = {
    ...state,
    papers: state.papers.slice(),
    evidence: state.evidence.slice(),
    history: state.history.concat([{ tool: canonical, at: state.steps }]),
    steps: state.steps + 1,
    lastAction: canonical,
  };
  switch (canonical) {
    case 'paper_search': {
      const explicit = Array.isArray(payload.papers) ? payload.papers.filter((p) => p && isNonEmptyString(p.id)) : [];
      const found = explicit.length > 0 ? explicit : synthesizePapers(payload.query, next.question);
      const seenPaper = new Set(next.papers.map((p) => p.id));
      const seenEvidence = new Set(next.evidence.map((e) => e.key));
      let added = 0;
      for (const p of found) {
        if (!p || !isNonEmptyString(p.id)) continue;
        if (seenPaper.has(p.id)) continue;
        seenPaper.add(p.id);
        const paper = { id: p.id, title: p.title ?? null, year: p.year ?? null };
        next.papers.push(paper);
        // 检索返回的段落先作为低分候选证据登记；gather 之后才产生高分证据。
        const candidateKey = `ev-cand-${paper.id}`;
        if (!seenEvidence.has(candidateKey)) {
          seenEvidence.add(candidateKey);
          next.evidence.push({
            key: candidateKey,
            score: 1,
            paperId: paper.id,
            summary: `retrieved passage from ${paper.id}`,
            origin: 'search',
          });
        }
        added += 1;
      }
      next.searches += 1;
      next.costUnits += found.length;
      next.lastActionDetail = `retrieved ${added} new paper(s)`;
      break;
    }
    case 'gather_evidence': {
      const explicit = Array.isArray(payload.chunks) ? payload.chunks : [];
      const chunks = explicit.length > 0 ? explicit : synthesizeChunks(next, payload.query);
      const ranked = rankEvidence(chunks, c.considerSources);
      const kept = ranked.slice(0, c.maxSources);
      const existing = new Set(next.evidence.map((e) => e.key));
      for (const e of kept) {
        if (existing.has(e.key)) continue;
        existing.add(e.key);
        next.evidence.push({
          key: e.key,
          score: e.score,
          paperId: e.paperId ?? null,
          summary: e.summary ?? null,
          origin: 'gather',
        });
      }
      next.gathers += 1;
      next.costUnits += ranked.length;
      next.lastActionDetail = `kept ${kept.length} of ${ranked.length} ranked chunk(s)`;
      break;
    }
    case 'citations_traversal': {
      const sources = highScoreSources(next);
      const graph = payload.citations && typeof payload.citations === 'object' ? payload.citations : {};
      const sourceLists = sources.map((id) => (Array.isArray(graph[id]) ? graph[id] : defaultCitationsFor(id)));
      const exclude = next.papers.map((p) => p.id);
      const picked = filterCitationOverlap(sourceLists, {
        overlapFraction: c.overlapFraction,
        limit: c.traversalLimit,
        exclude,
      });
      const seen = new Set(next.papers.map((p) => p.id));
      for (const id of picked) {
        if (seen.has(id)) continue;
        seen.add(id);
        next.papers.push({ id, title: null, year: null });
      }
      next.traversals += 1;
      next.costUnits += picked.length;
      next.lastActionDetail = `added ${picked.length} cited paper(s) from ${sources.length} source(s)`;
      break;
    }
    case 'generate_answer': {
      const top = rankEvidence(next.evidence, c.maxSources);
      const keys = top.map((e) => e.key);
      next.answer = {
        question: next.question,
        evidenceKeys: keys,
        context: top.map((e) => e.summary ?? '').filter(Boolean).join('\n---\n'),
        text: answerTextFor(next, keys),
      };
      next.finished = true;
      break;
    }
    default:
      throw new Error(`unknown tool: ${String(tool)}`);
  }
  const term = shouldTerminate(next);
  if (term.stop && !next.finished) return terminate(next, term.reason);
  return next;
}

// ---------- tool definitions (model-visible) ----------

const TOOL_DESCRIPTIONS = {
  paper_search: 'PaperQA2 step 1: retrieve candidate papers for a question. Must run before gather_evidence.',
  gather_evidence: 'PaperQA2 step 2: gather scored evidence chunks from retrieved papers (ranked, top-k kept).',
  citations_traversal: 'PaperQA2 step 3: traverse citations of high-score evidence sources (theta overlap gate, l limit).',
  generate_answer: 'PaperQA2 final step: answer from ranked evidence keys and finish the run.',
};

const TOOL_PARAMETERS = {
  paper_search: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search query for candidate papers.' },
      papers: {
        type: 'array',
        description: 'Optional explicit retrieved papers; omitted means deterministic local retrieval.',
        items: {
          type: 'object',
          properties: { id: { type: 'string' }, title: { type: 'string' } },
          required: ['id'],
          additionalProperties: false,
        },
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
  gather_evidence: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Phrase used to gather evidence passages.' },
      chunks: {
        type: 'array',
        description: 'Optional explicit evidence chunks; omitted means deterministic local passages.',
        items: {
          type: 'object',
          properties: {
            key: { type: 'string' },
            score: { type: 'number' },
            paperId: { type: 'string' },
            summary: { type: 'string' },
          },
          required: ['key', 'score'],
          additionalProperties: false,
        },
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
  citations_traversal: {
    type: 'object',
    properties: {
      citations: {
        type: 'object',
        description: 'Optional map source paper id -> cited ids; omitted means deterministic local graph.',
        additionalProperties: true,
      },
      paperIds: {
        type: 'array',
        description: 'Optional explicit source paper ids to traverse.',
        items: { type: 'string' },
      },
    },
    additionalProperties: false,
  },
  generate_answer: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'Question to answer from ranked evidence.' },
    },
    additionalProperties: false,
  },
};

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: { message: { type: 'string', description: 'Human-readable step result with the state snapshot.' } },
  required: ['message'],
  additionalProperties: false,
};

function toolMessage(tool, state) {
  const lines = [`${toolNameOf(tool)} ok: ${state.lastActionDetail ?? 'step applied'}.`];
  if (tool === 'generate_answer' && state.answer) lines.push(state.answer.text);
  lines.push(`state=${JSON.stringify(statusSnapshot(state))}`);
  const next = suggestNextActions(state);
  lines.push(`next=${next.length ? next.join(', ') : 'none'}`);
  return lines.join('\n');
}

// ---------- DSH plugin ----------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new Error('ctx required');
  const cfg = normalizeConfig(config);
  const runs = new Map();

  const persist = (id, state) => {
    runs.set(id, state);
    return state;
  };

  const advance = (state, tool, payload) => {
    const canonical = canonicalToolOf(tool) ?? tool;
    const next = applyToolResult(state, canonical, payload ?? {});
    return next;
  };

  const service = {
    start(question) {
      const state = createState(question, cfg);
      runs.set(state.id, state);
      return { id: state.id, state, status: statusSnapshot(state) };
    },
    get(id) {
      const s = runs.get(id);
      if (!s) throw new Error(`unknown run: ${String(id)}`);
      return s;
    },
    status(id) {
      return statusSnapshot(service.get(id));
    },
    prompt(id) {
      return buildToolPrompt(service.get(id));
    },
    canCall(id, tool) {
      return canCallTool(service.get(id), tool);
    },
    suggest(id) {
      return suggestNextActions(service.get(id));
    },
    step(id, tool, payload) {
      const state = service.get(id);
      let next;
      try {
        next = advance(state, tool, payload);
      } catch (error) {
        if (error && error.state && error.state !== state) persist(id, error.state);
        throw error;
      }
      return persist(id, next);
    },
    finish(id) {
      const s = service.get(id);
      return persist(id, terminate(s, 'manual'));
    },
    list() {
      return [...runs.keys()];
    },
  };

  const disposeService = ctx.provide(PREFIX, service);

  // Per-agent orchestration state: tool calls from the same Agent share one run.
  const agentRuns = new WeakMap();
  let anonymousRun = createState('PaperQA2 orchestration session', cfg);

  const stateForAgent = (agent) => {
    if (agent === undefined || agent === null) return anonymousRun;
    let state = agentRuns.get(agent);
    if (!state) {
      state = createState('PaperQA2 orchestration session', cfg);
      agentRuns.set(agent, state);
    }
    return state;
  };

  const storeForAgent = (agent, state) => {
    if (agent === undefined || agent === null) {
      anonymousRun = state;
      return;
    }
    agentRuns.set(agent, state);
  };

  const definitions = CANONICAL_TOOLS.map((tool) => ({
    name: toolNameOf(tool),
    description: TOOL_DESCRIPTIONS[tool],
    parameters: TOOL_PARAMETERS[tool],
    output: {
      schema: OUTPUT_SCHEMA,
      render(_args, value) {
        return [{ type: 'text', text: value.message }];
      },
    },
    async execute(args, exec) {
      const agent = exec && exec.agent;
      const state = stateForAgent(agent);
      let next;
      try {
        next = advance(state, tool, args ?? {});
      } catch (error) {
        if (error && error.state && error.state !== state) storeForAgent(agent, error.state);
        throw error;
      }
      storeForAgent(agent, next);
      return { message: toolMessage(tool, next) };
    },
  }));

  const disposeTools = definitions.map((definition) => ctx.tools.register(definition));

  const disposeSection = ctx.systemPrompt.section({
    name: `${PREFIX}.guidance`,
    order: 60,
    text: [
      'PaperQA2 orchestration loop (stateful, evidence-driven):',
      'paper_search -> gather_evidence -> (citations_traversal -> gather_evidence)* -> generate_answer.',
      'Call paper_search before gather_evidence; call gather_evidence before citations_traversal or generate_answer.',
      'Every tool result returns a state snapshot (papers/evidence/searches/gathers/traversals/steps/costUnits/finished/evidenceKeys).',
      'When evidence is insufficient, prefer another paper_search or a citations_traversal instead of answering.',
      'generate_answer finishes the run; after that any further tool call is rejected.',
    ].join('\n'),
  });

  return {
    name: PREFIX,
    service,
    tools: definitions.map((d) => d.name),
    dispose() {
      disposeTools.forEach((dispose) => dispose());
      disposeSection();
      disposeService?.();
    },
  };
}

export default { name, inject, apply };