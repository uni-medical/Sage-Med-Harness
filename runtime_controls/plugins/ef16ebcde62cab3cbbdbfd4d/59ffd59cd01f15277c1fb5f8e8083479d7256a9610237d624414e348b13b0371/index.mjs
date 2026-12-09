// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'agvf-orchestrator';

// 本插件是编排扩展：持有档案状态并通过模型可见上下文驱动回合，不替换 AgentFactory。
export const inject = ['systemPrompt'];

const PREFIX = 'agvfOrchestrator';
const CONTEXT_NAME = 'agvf-orchestrator:decision';
const CONTEXT_ORDER = 300;
const DEFAULT_MAX_ROUNDS = 8;

/* ------------------------------------------------------------------ *
 * 纯逻辑：策略约束图与缺陷势
 * ------------------------------------------------------------------ */

// 叶子节点: { id, weight }
// 内部节点: { id, op: 'and'|'or'|'not', children: [id...] }
// 图: { root, nodes: { id: node } }

export function validatePolicyGraph(graph) {
  if (!graph || typeof graph !== 'object') throw new TypeError('policy graph must be an object');
  const { root, nodes } = graph;
  if (typeof root !== 'string' || !root) throw new TypeError('policy graph root must be a non-empty string');
  if (!nodes || typeof nodes !== 'object') throw new TypeError('policy graph nodes must be an object');
  if (!Object.prototype.hasOwnProperty.call(nodes, root)) throw new Error(`root node ${root} not found`);

  const visiting = new Set();
  const done = new Set();

  const walk = (id) => {
    if (done.has(id)) return;
    if (visiting.has(id)) throw new Error(`policy graph contains a cycle at ${id}`);
    const node = nodes[id];
    if (!node || typeof node !== 'object') throw new Error(`missing node ${id}`);
    visiting.add(id);
    if (node.op === undefined) {
      if (typeof node.weight !== 'number' || !Number.isFinite(node.weight) || node.weight <= 0) {
        throw new Error(`leaf ${id} must have a positive finite weight`);
      }
    } else {
      if (!['and', 'or', 'not'].includes(node.op)) throw new Error(`node ${id} has unknown op ${node.op}`);
      if (!Array.isArray(node.children) || node.children.length === 0) {
        throw new Error(`node ${id} must have non-empty children`);
      }
      if (node.op === 'not' && node.children.length !== 1) {
        throw new Error(`not node ${id} must have exactly one child`);
      }
      for (const child of node.children) walk(child);
    }
    visiting.delete(id);
    done.add(id);
  };

  walk(root);
  return true;
}

export function leafIds(graph) {
  validatePolicyGraph(graph);
  return Object.keys(graph.nodes).filter((id) => graph.nodes[id].op === undefined).sort();
}

// 枚举所有满足前沿（最小满足叶子集合）。仅支持 and/or/not 的单调子集：
// not 只允许出现在叶子之上（作为“排除”谓词），其满足性由外部 sat 映射给出。
export function satisfyingFrontiers(graph) {
  validatePolicyGraph(graph);
  const { nodes, root } = graph;

  const memo = new Map();

  const frontiersOf = (id) => {
    if (memo.has(id)) return memo.get(id);
    const node = nodes[id];
    let result;
    if (node.op === undefined) {
      result = [[id]];
    } else if (node.op === 'not') {
      // 排除谓词：其“满足”等价于该叶子被排除，前沿视为该叶子本身
      result = [[node.children[0]]];
    } else if (node.op === 'or') {
      const acc = [];
      for (const child of node.children) acc.push(...frontiersOf(child));
      result = acc;
    } else {
      // and: 笛卡尔积后取并集
      let acc = [[]];
      for (const child of node.children) {
        const childFrontiers = frontiersOf(child);
        const next = [];
        for (const base of acc) {
          for (const cf of childFrontiers) {
            const merged = Array.from(new Set([...base, ...cf])).sort();
            next.push(merged);
          }
        }
        acc = next;
      }
      result = acc;
    }
    memo.set(id, result);
    return result;
  };

  const all = frontiersOf(root);
  // 去重 + 只保留最小集合
  const uniq = new Map();
  for (const f of all) uniq.set(f.join('|'), f);
  const list = [...uniq.values()];
  const minimal = list.filter(
    (f) => !list.some((g) => g !== f && g.length < f.length && g.every((x) => f.includes(x))),
  );
  return minimal;
}

// sat: Map<leafId, boolean> 或普通对象
export function deficiency(graph, sat) {
  validatePolicyGraph(graph);
  const get = (id) => {
    if (sat instanceof Map) return sat.get(id) === true;
    return Boolean(sat && sat[id]);
  };
  const frontiers = satisfyingFrontiers(graph);
  if (frontiers.length === 0) return Infinity;
  let best = Infinity;
  for (const frontier of frontiers) {
    let cost = 0;
    for (const leaf of frontier) {
      if (!get(leaf)) cost += graph.nodes[leaf].weight;
    }
    if (cost < best) best = cost;
  }
  return best;
}

// 最便宜前沿上的未满足叶子（按 id 排序）
export function openObligations(graph, sat) {
  validatePolicyGraph(graph);
  const get = (id) => {
    if (sat instanceof Map) return sat.get(id) === true;
    return Boolean(sat && sat[id]);
  };
  const frontiers = satisfyingFrontiers(graph);
  if (frontiers.length === 0) return [];
  let best = null;
  let bestCost = Infinity;
  for (const frontier of frontiers) {
    let cost = 0;
    for (const leaf of frontier) if (!get(leaf)) cost += graph.nodes[leaf].weight;
    if (cost < bestCost) {
      bestCost = cost;
      best = frontier;
    }
  }
  return best.filter((leaf) => !get(leaf)).sort();
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：引用接地门
 * ------------------------------------------------------------------ */

// assertion: { id, text, citations: [{ factId, sourceLocator }] }
// admissibleFactIds: Set<string> 已验证事实 id
export function isCitationGrounded(assertion, admissibleFactIds) {
  if (!assertion || typeof assertion !== 'object') return false;
  const cites = assertion.citations;
  if (!Array.isArray(cites) || cites.length === 0) return false;
  const allowed = admissibleFactIds instanceof Set ? admissibleFactIds : new Set(admissibleFactIds || []);
  for (const c of cites) {
    if (!c || typeof c !== 'object') return false;
    if (typeof c.factId !== 'string' || !c.factId) return false;
    if (typeof c.sourceLocator !== 'string' || !c.sourceLocator) return false;
    if (!allowed.has(c.factId)) return false;
  }
  return true;
}

export function gateAssertions(assertions, admissibleFactIds) {
  const allowed = admissibleFactIds instanceof Set ? admissibleFactIds : new Set(admissibleFactIds || []);
  const kept = [];
  const dropped = [];
  for (const a of assertions || []) {
    if (isCitationGrounded(a, allowed)) kept.push(a);
    else dropped.push(a);
  }
  return { kept, dropped };
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：追加式事实合并
 * ------------------------------------------------------------------ */

// 已验证事实: { id, key, sourceLocator, value? }
export function mergeFacts(existing, incoming) {
  const byId = new Map();
  for (const f of existing || []) byId.set(f.id, f);
  const added = [];
  const rejected = [];
  for (const f of incoming || []) {
    if (!f || typeof f !== 'object' || typeof f.id !== 'string' || !f.id) {
      rejected.push({ fact: f, reason: 'invalid-fact' });
      continue;
    }
    if (typeof f.sourceLocator !== 'string' || !f.sourceLocator) {
      rejected.push({ fact: f, reason: 'missing-source-locator' });
      continue;
    }
    if (byId.has(f.id)) {
      rejected.push({ fact: f, reason: 'duplicate-id' });
      continue;
    }
    byId.set(f.id, f);
    added.push(f);
  }
  return { facts: [...byId.values()], added, rejected };
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：轮次控制器
 * ------------------------------------------------------------------ */

// 单轮结果: { newFacts: [], weaknessSet: [], draft: [] }
// 返回 { action: 'continue'|'halt', reason }
export function decideRound({ round, maxRounds, weaknessSet, newFactCount, deficiencyBefore, deficiencyAfter }) {
  if (!Number.isInteger(round) || round < 0) throw new TypeError('round must be a non-negative integer');
  if (!Number.isInteger(maxRounds) || maxRounds < 0) throw new TypeError('maxRounds must be a non-negative integer');
  if (!Array.isArray(weaknessSet)) throw new TypeError('weaknessSet must be an array');
  if (!Number.isInteger(newFactCount) || newFactCount < 0) throw new TypeError('newFactCount must be a non-negative integer');

  if (deficiencyAfter === 0) return { action: 'halt', reason: 'complete-frontier' };
  if (weaknessSet.length === 0) return { action: 'halt', reason: 'empty-weakness-set' };
  if (newFactCount === 0) return { action: 'halt', reason: 'no-new-admissible-facts' };
  if (round + 1 >= maxRounds) return { action: 'halt', reason: 'budget-exhausted' };
  if (deficiencyAfter > deficiencyBefore) {
    throw new Error('deficiency increased; monotone-evidence invariant violated');
  }
  return { action: 'continue', reason: 'progress' };
}

/* ------------------------------------------------------------------ *
 * 编排器服务
 * ------------------------------------------------------------------ */

function renderObligationList(ids) {
  return ids.length > 0 ? ids.join(', ') : 'none';
}

function createOrchestrator(config = {}) {
  const maxRounds = Number.isInteger(config.maxRounds) && config.maxRounds >= 0 ? config.maxRounds : DEFAULT_MAX_ROUNDS;

  // 当前活跃档案：最近创建或最近推进的 episode。模型可见上下文只读取它，
  // 因此控制器决策（继续/终止、下一目标、缺陷势、残差义务）随真实状态变化。
  let active = null;

  const describeDecision = () => {
    if (!active) return '';
    const snap = active.snapshot();
    const lines = [
      `AGVF orchestrator decision for dossier ${snap.episodeId} (policy root: ${snap.policyRoot}).`,
    ];
    if (snap.halted) {
      lines.push(`Controller decision: halt at fixed point - reason: ${snap.haltReason}.`);
      lines.push(`Round t=${snap.round} of budget N=${maxRounds}; deficiency D(s)=${snap.deficiency}.`);
      lines.push(`Residual unmet obligations for human review (HITL): ${renderObligationList(snap.openObligations)}.`);
      lines.push(
        'Do not fabricate evidence or citations to close a residual gap; report the remaining obligations for human review.',
      );
    } else {
      const nextTarget = snap.openObligations.length > 0 ? snap.openObligations[0] : 'none';
      lines.push(
        `Controller decision: continue - reason: ${snap.round === 0 ? 'initial' : 'progress'}.`,
      );
      lines.push(`Round t=${snap.round} of budget N=${maxRounds}; deficiency D(s)=${snap.deficiency}.`);
      lines.push(`Next target obligation: ${nextTarget}.`);
      lines.push(`Remaining open obligations: ${renderObligationList(snap.openObligations)}.`);
    }
    const controllerRounds = snap.trace.filter((t) => t.agent === 'controller').length;
    lines.push(
      `Audit trail: ${snap.trace.length} append-only transition(s), ${controllerRounds} controller decision(s), dossier version ${snap.version}.`,
    );
    return lines.join('\n');
  };

  const createEpisode = ({ policyGraph, evidencePool = [], agents = {} } = {}) => {
    validatePolicyGraph(policyGraph);
    const episodeId = randomUUID();
    const trace = [];
    let version = 0;
    let facts = [];
    let draft = [];
    let round = 0;
    let halted = false;
    let haltReason = null;
    let open = [];

    const factIndex = () => {
      const m = new Map();
      for (const f of facts) m.set(f.key, f);
      return m;
    };

    const satMap = () => {
      const idx = factIndex();
      const sat = new Map();
      for (const leaf of leafIds(policyGraph)) sat.set(leaf, idx.has(leaf));
      return sat;
    };

    const record = (entry) => {
      version += 1;
      trace.push({ version, round, ...entry });
    };

    const currentDeficiency = () => deficiency(policyGraph, satMap());

    const snapshot = () => ({
      episodeId,
      policyRoot: policyGraph.root,
      version,
      round,
      halted,
      haltReason,
      facts: facts.map((f) => ({ ...f })),
      draft: draft.map((a) => ({ ...a })),
      openObligations: [...open],
      deficiency: currentDeficiency(),
      trace: trace.map((t) => ({ ...t })),
    });

    const runRound = async () => {
      active = episode;
      if (halted) return { halted: true, reason: haltReason, open };
      const before = currentDeficiency();
      const openBefore = openObligations(policyGraph, satMap());

      // R: 检索
      let retrieved = [];
      if (typeof agents.retrieve === 'function') {
        retrieved = (await agents.retrieve({ episodeId, round, openObligations: openBefore, evidencePool })) || [];
      }
      const merged = mergeFacts(facts, retrieved);
      facts = merged.facts;
      record({ agent: 'retrieval', added: merged.added.length, rejected: merged.rejected.length });

      // G: 缺口分析（最便宜前沿上的未满足义务）
      const sat = satMap();
      const gap = openObligations(policyGraph, sat);
      record({ agent: 'gapAnalysis', open: gap });

      // Syn: 门控合成（引用接地门在写路径内）
      let candidates = [];
      if (typeof agents.synthesize === 'function') {
        candidates = (await agents.synthesize({ episodeId, round, openObligations: gap, facts })) || [];
      }
      const admissible = new Set(facts.map((f) => f.id));
      const gated = gateAssertions(candidates, admissible);
      draft = [...draft, ...gated.kept];
      record({ agent: 'synthesis', kept: gated.kept.length, dropped: gated.dropped.length });

      // K: 对抗批评
      let weaknessSet = [];
      if (typeof agents.critique === 'function') {
        weaknessSet = (await agents.critique({ episodeId, round, draft, policyGraph })) || [];
      } else {
        weaknessSet = openObligations(policyGraph, satMap());
      }
      record({ agent: 'critique', weaknessSet });

      const after = currentDeficiency();
      const decision = decideRound({
        round,
        maxRounds,
        weaknessSet,
        newFactCount: merged.added.length,
        deficiencyBefore: before,
        deficiencyAfter: after,
      });

      round += 1;
      open = openObligations(policyGraph, satMap());
      if (decision.action === 'halt') {
        halted = true;
        haltReason = decision.reason;
      }
      record({ agent: 'controller', decision: decision.action, reason: decision.reason, deficiency: after });
      return { halted, reason: haltReason, open, deficiency: after };
    };

    const episode = {
      episodeId,
      runRound,
      snapshot,
      describe: describeDecision,
      get halted() {
        return halted;
      },
    };

    active = episode;
    return episode;
  };

  return {
    maxRounds,
    createEpisode,
    describeDecision,
    activeEpisode: () => active,
  };
}

/* ------------------------------------------------------------------ *
 * DSH 插件入口
 * ------------------------------------------------------------------ */

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const service = createOrchestrator(config);
  ctx.provide(`${PREFIX}`, service);

  // 把控制器当前决策物化进模型可见上下文：真实 Agent 回合的请求正文携带
  // 继续/终止、下一目标义务、缺陷势与残差义务，使控制器实际驱动执行。
  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: CONTEXT_ORDER,
      required: true,
      text: () => service.describeDecision(),
    });
  }

  return service;
}

export default { name, inject, apply };