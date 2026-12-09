// LOCKED: false
// LOCKED: false
/**
 * AGVF 缺陷势与引用接地评价反馈（evaluationFeedback 扩展服务）。
 *
 * 范围（与论文 §3.4–§3.5、§5.6 对应，均为“测量”而非“控制”）：
 *  - 从真实 DSH 会话事件采集每轮证据与草稿状态；
 *  - 计算最便宜未满足前沿上的加权缺陷势 D(s)（式 4）、引用接地违规计数
 *    Ccite(s)（Def 3.3）、单调性与严格下降反馈（Lemma 3.1）；
 *  - 暴露 Theorem 3.2 的三个终止出口：satisfied-frontier（D=0）、
 *    residual-evidence-gap（无新证据的有限缺口）、budget-exhausted（预算 N）；
 *  - 提供消融对比差值工具 ablationDelta（§5.6）。
 *
 * 真实事件契约（DSH session format v4）：
 *  - 审计记录必须由 SDK `appendPluginRecord(session,
 *    'plugin:agvf-deficiency-feedback/audit', payload)` 写入，payload 的
 *    `kind` 为 graph | evidence | draft | round；SDK 会把记录标记为
 *    ignorable，因此会话仍可重放；
 *  - 本插件是只读观察者：只消费这些记录，不追加事件、不回写会话、
 *    不调用模型、不决定模型/工具调用；
 *  - 仅为历史调用方保留旧自定义前缀 `agvfDeficiencyFeedback/*` 的读取映射；
 *    该前缀不是合法 v4 事件，新的写入方必须使用上面的 SDK 记录。
 *
 * 明确的非声明：
 *  - 本插件不替换 ReAct 循环，不决定下一次模型/工具调用，不发起检索或模型请求；
 *  - 本插件只对候选草稿计数 Ccite，不实现写入拒绝门控，因此不声称强制
 *    Lemma 3.4 的“无接地断言不得进入共享状态”；
 *  - 论文的语义蕴含、真实 LLM 批评器、真实申诉结局均未实现。
 *
 * 纯确定性计算，不调用模型。
 */

export const name = 'agvf-deficiency-feedback';
export const inject = [];

const PREFIX = 'agvfDeficiencyFeedback';
const RECORD_TYPE = 'plugin:agvf-deficiency-feedback/audit';
const SERVICE = `${PREFIX}Service`;
const AUDIT_KINDS = new Set(['graph', 'evidence', 'draft', 'round']);

// ---------- 纯逻辑 ----------

/** 校验并规范化策略约束图。
 * graph = { root: string, nodes: { [id]: {type:'leaf'|'and'|'or'|'not', weight?, children?, predicate?} } }
 */
export function normalizeGraph(graph) {
  if (!graph || typeof graph !== 'object') throw new Error('graph must be an object');
  const nodes = graph.nodes;
  if (!nodes || typeof nodes !== 'object') throw new Error('graph.nodes must be an object');
  const root = graph.root;
  if (typeof root !== 'string' || !(root in nodes)) throw new Error('graph.root must reference an existing node');
  const out = {};
  for (const [id, n] of Object.entries(nodes)) {
    if (!n || typeof n !== 'object') throw new Error(`node ${id} must be an object`);
    const type = n.type;
    if (type === 'leaf') {
      const w = n.weight === undefined ? 1 : n.weight;
      if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0) throw new Error(`leaf ${id} weight must be a positive finite number`);
      out[id] = { type: 'leaf', weight: w, predicate: typeof n.predicate === 'string' ? n.predicate : id };
    } else if (type === 'and' || type === 'or') {
      if (!Array.isArray(n.children) || n.children.length === 0) throw new Error(`node ${id} children must be a non-empty array`);
      for (const c of n.children) if (typeof c !== 'string' || !(c in nodes)) throw new Error(`node ${id} child ${c} missing`);
      out[id] = { type, children: n.children.slice() };
    } else if (type === 'not') {
      if (typeof n.child !== 'string' || !(n.child in nodes)) throw new Error(`node ${id} child missing`);
      out[id] = { type: 'not', child: n.child };
    } else {
      throw new Error(`node ${id} has unknown type ${String(type)}`);
    }
  }
  // 环检测
  const state = {};
  const visit = (id) => {
    if (state[id] === 1) throw new Error(`cycle detected at ${id}`);
    if (state[id] === 2) return;
    state[id] = 1;
    const n = out[id];
    if (n.type === 'and' || n.type === 'or') for (const c of n.children) visit(c);
    else if (n.type === 'not') visit(n.child);
    state[id] = 2;
  };
  visit(root);
  return { root, nodes: out };
}

/** 计算叶子满足情况：satisfied 为叶子 id 集合。 */
export function leafSatisfaction(graph, satisfiedLeafIds) {
  const g = normalizeGraph(graph);
  const sat = new Set(satisfiedLeafIds || []);
  const memo = new Map();
  const evalNode = (id) => {
    if (memo.has(id)) return memo.get(id);
    const n = g.nodes[id];
    let v;
    if (n.type === 'leaf') v = sat.has(id);
    else if (n.type === 'and') v = n.children.every(evalNode);
    else if (n.type === 'or') v = n.children.some(evalNode);
    else if (n.type === 'not') v = !evalNode(n.child);
    memo.set(id, v);
    return v;
  };
  return { rootSatisfied: evalNode(g.root), evalNode };
}

/** 枚举所有满足前沿（最小叶子集合，其联合满足使根为真）。
 * 采用递归：返回每个节点在“该节点为真”前提下的最小满足叶子集合列表。
 * 对 not 节点，返回空集合（视为已由排除条件满足，不贡献叶子成本）。
 */
export function enumerateFrontiers(graph) {
  const g = normalizeGraph(graph);
  const memo = new Map();
  const frontiersOf = (id) => {
    if (memo.has(id)) return memo.get(id);
    const n = g.nodes[id];
    let res;
    if (n.type === 'leaf') {
      res = [[id]];
    } else if (n.type === 'or') {
      res = [];
      for (const c of n.children) for (const f of frontiersOf(c)) res.push(f);
    } else if (n.type === 'and') {
      res = [[]];
      for (const c of n.children) {
        const childF = frontiersOf(c);
        const next = [];
        for (const acc of res) for (const cf of childF) next.push(acc.concat(cf));
        res = next;
      }
    } else if (n.type === 'not') {
      res = [[]];
    }
    // 去重
    const seen = new Set();
    const uniq = [];
    for (const f of res) {
      const key = f.slice().sort().join('|');
      if (!seen.has(key)) { seen.add(key); uniq.push(f); }
    }
    memo.set(id, uniq);
    return uniq;
  };
  return frontiersOf(g.root);
}

/** 计算缺陷势 D(s)：最便宜未满足前沿的加权成本（论文式 4）。 */
export function deficiency(graph, satisfiedLeafIds) {
  const g = normalizeGraph(graph);
  const sat = new Set(satisfiedLeafIds || []);
  const frontiers = enumerateFrontiers(g);
  if (frontiers.length === 0) return { D: Infinity, cheapestFrontier: null, openLeaves: [] };
  let best = Infinity;
  let bestFrontier = null;
  for (const f of frontiers) {
    let cost = 0;
    for (const leaf of f) if (!sat.has(leaf)) cost += g.nodes[leaf].weight;
    if (cost < best) { best = cost; bestFrontier = f; }
  }
  const openLeaves = bestFrontier ? bestFrontier.filter((l) => !sat.has(l)) : [];
  return { D: best, cheapestFrontier: bestFrontier, openLeaves };
}

/** 引用接地违规计数（Def 3.3）：assertions = [{id, citations:[factId...]}]，verifiedFacts 为合法事实 id 集合。 */
export function citationViolations(assertions, verifiedFacts) {
  if (!Array.isArray(assertions)) throw new Error('assertions must be an array');
  const facts = new Set(verifiedFacts || []);
  let violations = 0;
  const offending = [];
  for (const a of assertions) {
    if (!a || typeof a !== 'object') throw new Error('assertion must be an object');
    const cites = Array.isArray(a.citations) ? a.citations : [];
    const ok = cites.length > 0 && cites.every((c) => facts.has(c));
    if (!ok) { violations += 1; offending.push(a.id ?? null); }
  }
  return { violations, offending };
}

/** 单轮反馈：比较前后缺陷势，判定是否严格下降（Lemma 3.1）与量子下界。 */
export function roundFeedback(prevD, nextD, wmin) {
  if (typeof prevD !== 'number' || typeof nextD !== 'number') throw new Error('deficiency values must be numbers');
  if (typeof wmin !== 'number' || !(wmin > 0)) throw new Error('wmin must be positive');
  const monotone = nextD <= prevD;
  const strictlyReduced = nextD < prevD;
  const quantumOk = !strictlyReduced || (prevD - nextD) >= wmin - 1e-9;
  return { monotone, strictlyReduced, quantumOk, delta: prevD - nextD };
}

/** 消融对比：给定两组指标，返回差值（§5.6 的“移除门 / 移除批评器”臂统计）。 */
export function ablationDelta(full, ablated) {
  if (!full || !ablated) throw new Error('both arms required');
  const keys = ['groundingViolations', 'fabricatedAssertions', 'solvedRate', 'meanFinalDeficiency'];
  const out = {};
  for (const k of keys) {
    const a = full[k];
    const b = ablated[k];
    if (typeof a === 'number' && typeof b === 'number') out[k] = b - a;
  }
  return out;
}

/** 解析已注册服务，用于避免同一上下文重复激活时重复监听与重复 provide。 */
function findRegisteredService(ctx) {
  try {
    const existing = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE) : undefined;
    if (existing && typeof existing === 'object' && typeof existing.getEpisode === 'function') return existing;
  } catch {
    /* reflect 不可用时按未注册处理 */
  }
  return undefined;
}

// ---------- 插件 ----------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('apply: ctx is required');

  const existing = findRegisteredService(ctx);
  if (existing) return { service: existing };

  const maxRounds = Number.isInteger(config.maxRounds) && config.maxRounds > 0 ? config.maxRounds : 8;
  const wmin = typeof config.wmin === 'number' && config.wmin > 0 ? config.wmin : 1;

  const episodes = new Map();

  const ensureEpisode = (sessionId) => {
    let ep = episodes.get(sessionId);
    if (!ep) {
      ep = {
        sessionId,
        graph: null,
        satisfiedLeaves: new Set(),
        verifiedFacts: new Set(),
        assertions: [],
        rounds: [],
        prevD: null,
        terminated: false,
        terminationReason: null,
        openLeaves: [],
      };
      episodes.set(sessionId, ep);
    }
    return ep;
  };

  const evaluateRound = (sessionId) => {
    const ep = episodes.get(sessionId);
    if (!ep || !ep.graph) throw new Error('graph not set for session');
    const { D, openLeaves } = deficiency(ep.graph, ep.satisfiedLeaves);
    const cite = citationViolations(ep.assertions, ep.verifiedFacts);
    const fb = ep.prevD === null ? null : roundFeedback(ep.prevD, D, wmin);
    const round = {
      index: ep.rounds.length,
      D,
      openLeaves: openLeaves.slice(),
      citationViolations: cite.violations,
      offendingAssertions: cite.offending.slice(),
      feedback: fb,
    };
    ep.rounds.push(round);
    ep.prevD = D;
    ep.openLeaves = openLeaves.slice();
    // Theorem 3.2 的出口优先级：先 D=0，再预算 N，最后无新证据的有限缺口。
    if (D === 0) {
      ep.terminated = true;
      ep.terminationReason = 'satisfied-frontier';
    } else if (ep.rounds.length >= maxRounds) {
      ep.terminated = true;
      ep.terminationReason = 'budget-exhausted';
    } else if (fb && !fb.strictlyReduced && ep.rounds.length > 1) {
      ep.terminated = true;
      ep.terminationReason = 'residual-evidence-gap';
    }
    return round;
  };

  const getEpisode = (sessionId) => {
    const ep = episodes.get(sessionId);
    if (!ep) return null;
    return {
      sessionId: ep.sessionId,
      rounds: ep.rounds.map((r) => ({
        ...r,
        openLeaves: r.openLeaves.slice(),
        offendingAssertions: r.offendingAssertions.slice(),
        feedback: r.feedback ? { ...r.feedback } : null,
      })),
      terminated: ep.terminated,
      terminationReason: ep.terminationReason,
      openLeaves: ep.openLeaves.slice(),
      finalDeficiency: ep.prevD,
    };
  };

  const summary = (sessionId) => {
    const ep = episodes.get(sessionId);
    if (!ep) return null;
    const totalViolations = ep.rounds.reduce((s, r) => s + r.citationViolations, 0);
    const monotone = ep.rounds.every((r) => !r.feedback || r.feedback.monotone);
    return {
      rounds: ep.rounds.length,
      finalDeficiency: ep.prevD,
      totalCitationViolations: totalViolations,
      monotone,
      terminated: ep.terminated,
      terminationReason: ep.terminationReason,
      openLeaves: ep.openLeaves.slice(),
    };
  };

  const service = {
    setGraph(sessionId, graph) {
      const ep = ensureEpisode(sessionId);
      ep.graph = normalizeGraph(graph);
      return ep.graph;
    },
    addSatisfiedLeaves(sessionId, leafIds) {
      const ep = ensureEpisode(sessionId);
      for (const l of leafIds || []) ep.satisfiedLeaves.add(l);
      return ep.satisfiedLeaves.size;
    },
    addVerifiedFacts(sessionId, factIds) {
      const ep = ensureEpisode(sessionId);
      for (const f of factIds || []) ep.verifiedFacts.add(f);
      return ep.verifiedFacts.size;
    },
    setAssertions(sessionId, assertions) {
      const ep = ensureEpisode(sessionId);
      ep.assertions = Array.isArray(assertions) ? assertions.slice() : [];
      return ep.assertions.length;
    },
    evaluateRound,
    getEpisode,
    summary,
    ablation: (full, ablated) => ablationDelta(full, ablated),
  };

  const dispose = ctx.provide(SERVICE, service);

  /** 按 audit kind 推进评价状态；非法数据只跳过该记录，不污染其它会话。 */
  const ingestAudit = (sessionId, kind, data) => {
    if (!AUDIT_KINDS.has(kind)) return;
    if (kind === 'graph') {
      try {
        service.setGraph(sessionId, data.graph);
      } catch {
        /* 非法图不产生评价状态：后续记录因缺少有效图被忽略 */
      }
      return;
    }
    // 其余记录只在已载入有效策略图的 episode 上生效。
    const ep = episodes.get(sessionId);
    if (!ep || !ep.graph) return;
    if (kind === 'evidence') {
      if (Array.isArray(data.satisfiedLeaves)) service.addSatisfiedLeaves(sessionId, data.satisfiedLeaves);
      if (Array.isArray(data.verifiedFacts)) service.addVerifiedFacts(sessionId, data.verifiedFacts);
    } else if (kind === 'draft') {
      if (Array.isArray(data.assertions)) service.setAssertions(sessionId, data.assertions);
    } else if (kind === 'round') {
      try {
        evaluateRound(sessionId);
      } catch {
        /* 证据/草稿数据异常时跳过该轮，保持服务可读 */
      }
    }
  };

  // 真实驱动入口：宿主 session/event。只读采集，不追加事件、不调用模型、
  // 不干预原生 Agent 循环。新契约是 SDK 插件记录；旧前缀仅为兼容保留。
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      const sid = session && session.id;
      if (sid === undefined || sid === null || !event || typeof event.type !== 'string') return;
      const data = event.data && typeof event.data === 'object' ? event.data : {};
      if (event.type === RECORD_TYPE) {
        if (typeof data.kind === 'string') ingestAudit(sid, data.kind, data);
        return;
      }
      if (event.type.startsWith(`${PREFIX}/`)) {
        ingestAudit(sid, event.type.slice(PREFIX.length + 1), data);
      }
    });
  }

  return { service, dispose };
}

export const __test__ = {
  PREFIX,
  RECORD_TYPE,
  SERVICE,
  normalizeGraph,
  leafSatisfaction,
  enumerateFrontiers,
  deficiency,
  citationViolations,
  roundFeedback,
  ablationDelta,
};