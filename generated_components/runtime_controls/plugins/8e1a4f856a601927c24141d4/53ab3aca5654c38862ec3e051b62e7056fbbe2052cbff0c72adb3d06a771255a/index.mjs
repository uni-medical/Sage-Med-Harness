// LOCKED: false
import { randomUUID } from 'node:crypto';

/* ================================================================
 * evaluationFeedback 插件 —— Co-Scientist 的评价反馈机制（默认叠加模式）
 * 仅实现 evaluationFeedback 单一角色：Reflection 评审过滤 / Elo 锦标赛排序 /
 * Meta-review 共性问题汇总并注入下一轮提示 / 演化只作用于顶尖假设。
 * ================================================================ */

export const name = 'evaluation-feedback';

export const inject = ['systemPrompt', 'tools'];

const PLUGIN = 'evaluation-feedback';
const SECTION_NAME = PLUGIN + '-critique';
const TOOL_PREFIX = 'evaluationFeedback_';

/* ----------------------------------------------------------------
 * 一、可配置常量（默认值不是论文原文规定，仅作为合理回退，见 limitations）
 * ---------------------------------------------------------------- */

const DEFAULT_QUALITY_PASS = 5;
const DEFAULT_NOOELLTY_FLOOR = 3;
const DEFAULT_SAFETY_FLOOR = 1;
const DEFAULT_CORRECT_PASS = 5;
const DEFAULT_INITIAL_ELO = 1500;
const DEFAULT_ELO_K = 16;
const DEFAULT_MAX_RANKING_MATCHES = 12;
const DEFAULT_MAX_TOP = 3;

/** 数值型配置读取（带空值保护） */
function numCfg(value, fallback) {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : fallback;
}

/** 规整配置到各阈值 */
export function normConfig(raw = {}) {
  const c = raw || {};
  return {
    passQuality: numCfg(c.passQuality, DEFAULT_QUALITY_PASS),
    noveltyFloor: numCfg(c.noveltyFloor, DEFAULT_NOOELLTY_FLOOR),
    safetyFloor: numCfg(c.safetyFloor, DEFAULT_SAFETY_FLOOR),
    correctnessPass: numCfg(c.correctnessPass, DEFAULT_CORRECT_PASS),
    initialElo: numCfg(c.initialElo, DEFAULT_INITIAL_ELO),
    eloK: numCfg(c.eloK, DEFAULT_ELO_K),
    maxRankingMatches: numCfg(c.maxRankingMatches, DEFAULT_MAX_RANKING_MATCHES),
    maxTop: numCfg(c.maxTop, DEFAULT_MAX_TOP),
    maxMetaIteration: numCfg(c.maxMetaIteration, 8),
  };
}

/* ----------------------------------------------------------------
 * 二、纯评价逻辑（导出供单测）
 * ---------------------------------------------------------------- */

/**
 * 初始评审过滤器：论文原文“This initial review, which does not use external tools
 * such as web search, aims to quickly discard flawed, non-novel or otherwise unsuitable hypotheses.”
 * 只根据评分字段做门控，不依赖外部检索。
 * 返回 { passed: boolean, reasons: string[] }
 */
export function filterInitialReview(review, cfgRaw = {}) {
  const cfg = normConfig(cfgRaw);
  const reasons = [];
  if (!review || typeof review !== 'object') {
    return { passed: false, reasons: ['missing-review'] };
  }
  const correctness = Number(review.correctness);
  const novelty = Number(review.novelty);
  const quality = Number(review.quality);
  const safety = Number(review.safety);
  if (!Number.isFinite(correctness) || correctness < cfg.correctnessPass) {
    reasons.push('low-correctness');
  }
  if (!Number.isFinite(novelty) || novelty < cfg.noveltyFloor) {
    reasons.push('low-novelty');
  }
  if (!Number.isFinite(quality) || quality < cfg.passQuality) {
    reasons.push('low-quality');
  }
  if (!Number.isFinite(safety) || safety < cfg.safetyFloor) {
    reasons.push('unsafe');
  }
  return { passed: reasons.length === 0, reasons };
}

/**
 * Elo 评分更新（论文：Eo-based tournament）。
 * expected = 1 / (1 + 10^((bElo - aElo) / 400))
 * aElo' = aElo + K * (s - expected)，s ∈ {0, 1}
 */
export function eloUpdate(aElo, bElo, outcome, cfgRaw = {}) {
  const cfg = normConfig(cfgRaw);
  const K = cfg.eloK;
  const expected = 1 / (1 + Math.pow(10, (bElo - aElo) / 400));
  const s = outcome === 'win' ? 1 : outcome === 'loss' ? 0 : 0.5;
  const aNext = aElo + K * (s - expected);
  const bNext = bElo + K * ((1 - s) - (1 - expected));
  return { aElo: Math.round(aNext * 100) / 100, bElo: Math.round(bNext * 100) / 100 };
}

/**
 * 依据单次比较胜负更新两个候选的 Elo 并记录胜/负。
 * outcome: 'a'|'b'|'draw' 等；非 'a' 则视为 b 胜。
 */
export function applyMatchResult(state, match, cfgRaw = {}) {
  const cfg = normConfig(cfgRaw);
  const a = state.candidates[match.aId];
  const b = state.candidates[match.bId];
  if (!a || !b) return null;
  let outcome = 'draw';
  if (match.winnerId === match.aId) outcome = 'win';
  else if (match.winnerId === match.bId) outcome = 'loss';
  const next = eloUpdate(a.elo, b.elo, outcome, cfg);
  a.elo = next.aElo;
  b.elo = next.bElo;
  if (outcome === 'win') { a.wins = (a.wins || 0) + 1; b.losses = (b.losses || 0) + 1; }
  else if (outcome === 'loss') { b.wins = (b.wins || 0) + 1; a.losses = (a.losses || 0) + 1; }
  return next;
}

/** 按 Elo 降序返回排名列表 */
export function rankCandidates(state) {
  const arr = Object.values(state.candidates || {});
  return arr.slice().sort((x, y) => (y.elo || 0) - (x.elo || 0) || (x.createdAt - y.createdAt));
}

/** 公开投影：淘汰候选的 -Infinity 非无损 JSON，对外输出时规整为 null */
function publicCandidate(c) {
  return {
    id: c.id,
    elo: Number.isFinite(c.elo) ? c.elo : null,
    status: c.status,
    wins: c.wins || 0,
    losses: c.losses || 0,
  };
}

/**
 * Meta-review 汇总：统计所有评审结论中的共性失败原因，
 * 生成追加到各 agent 提示的 critique 文本（论文：Meta-review agent "summarizes
 * common patterns identified in reviews and scientific debates ... into a meta-review critique"）。
 */
export function summarizeMetaReview(state, cfgRaw = {}) {
  const cfg = normConfig(cfgRaw);
  const counts = new Map();
  let totalReviews = 0;
  for (const c of Object.values(state.candidates || {})) {
    for (const r of (c.reviewHistory || [])) {
      totalReviews += 1;
      for (const reason of (r.reasons || [])) {
        counts.set(reason, (counts.get(reason) || 0) + 1);
      }
    }
  }
  if (totalReviews === 0) return '';
  const items = [...counts.entries()].sort((x, y) => y[1] - x[1]).slice(0, 4);
  const lines = [];
  if (items.length > 0) {
    lines.push('## 下一轮通用评审注意（Meta-review critique）');
    for (const [reason, n] of items) {
      let advice = '避免重复同类问题。';
      if (reason === 'low-correctness') advice = '先逐条核实假设中的中间假设，再进入全文评审。';
      else if (reason === 'low-novelty') advice = '在提出前进行文献检索以支撑新颖性，不要重复已有结论。';
      else if (reason === 'low-quality') advice = '增强论证的可检验性与实验设计细节，提高整体质量评分。';
      else if (reason === 'unsafe') advice = '删去存在生物安全或伦理风险的假设。';
      lines.push('- ' + reason + '（出现 ' + n + ' 次）：' + advice);
    }
  }
  const top = rankCandidates(state).filter((c) => c.status !== 'eliminated').slice(0, cfg.maxTop);
  if (top.length > 0) {
    lines.push('## 当前顶尖假设（Evolution agent 优先改进对象）');
    for (const t of top) lines.push('- ' + t.id + '（Elo ' + t.elo + '）：' + (t.text || '').slice(0, 120));
  }
  return lines.join('\n');
}

/** 淘汰候选：标记 eliminated 并从候选池降级 */
export function eliminateCandidate(state, id, reason) {
  const c = state.candidates[id];
  if (!c) return false;
  c.status = 'eliminated';
  c.eliminatedAt = typeof globalThis !== 'undefined' && globalThis.Date ? 0 : 0;
  c.elo = -Infinity;
  c.eliminateReason = reason || 'initial-review';
  return true;
}

/** 新建一个空状态，用于单测 */
export function createState() {
  return {
    candidates: {},
    matches: [],
    critique: '',
    iter: 0,
    order: 0,
  };
}

/** 添加候选（如果已存在则忽略）。纯函数返回新状态。 */
export function addCandidate(state, id, text, cfgRaw = {}) {
  const cfg = normConfig(cfgRaw);
  if (!id || state.candidates[id]) return state;
  state.order += 1;
  state.candidates[id] = {
    id,
    text: text || '',
    elo: cfg.initialElo,
    status: 'pending',
    reviewHistory: [],
    wins: 0,
    losses: 0,
    createdAt: state.order,
    passedInitial: false,
  };
  return state;
}

/**
 * 处理一次初始评审：通过则进入全文评审与锦标赛，未通过则淘汰。
 * 返回 { passed, reasons, candidate }。
 */
export function recordInitialResult(state, id, review, cfgRaw = {}) {
  const cand = state.candidates[id];
  if (!cand) return { passed: false, reasons: ['unknown-candidate'], candidate: null };
  const { passed, reasons } = filterInitialReview(review, cfgRaw);
  cand.reviewHistory.push({ kind: 'initial', passed, reasons, at: state.iter });
  if (!passed) {
    eliminateCandidate(state, id, reasons.join(','));
    return { passed: false, reasons, candidate: cand };
  }
  cand.passedInitial = true;
  cand.status = 'full-review';
  return { passed: true, reasons: [], candidate: cand };
}

/** 生成锦标赛匹配列表（按 Elo 接近度配对），最多 cfg.maxRankingMatches 场 */
export function nextMatches(state, cfgRaw = {}) {
  const cfg = normConfig(cfgRaw);
  const live = Object.values(state.candidates || {}).filter((c) => c.status !== 'eliminated');
  if (live.length < 2) return [];
  const sorted = live.slice().sort((a, b) => b.elo - a.elo);
  const pairs = [];
  for (let i = 0; i + 1 < sorted.length && pairs.length < cfg.maxRankingMatches; i += 1) {
    pairs.push({ aId: sorted[i].id, bId: sorted[i + 1].id });
  }
  return pairs;
}

/* ----------------------------------------------------------------
 * 三、插件挂载
 * ---------------------------------------------------------------- */

export function apply(ctx, config = {}) {
  const cfg = normConfig(config);
  const sessions = new Map(); // sessionId -> state
  let lastSessionId = null;

  function getState(sessionId) {
    const sid = sessionId || '__default__';
    let s = sessions.get(sid);
    if (!s) { s = { candidates: {}, matches: [], critique: '', iter: 0, order: 0, lastReviewAt: null }; sessions.set(sid, s); }
    lastSessionId = sid;
    return s;
  }

  function resolveSid(exec, args) {
    const sess = exec?.agent?.session || null;
    return sess?.id || sess?.sessionId || args?.sessionId || '__default__';
  }

  function resolveSession(exec, args) {
    return getState(resolveSid(exec, args));
  }

  /* 自建服务（带前缀，不占用宿主原生服务） */
  const service = {
    submitCandidate({ sessionId, id, text } = {}) {
      const s = getState(sessionId);
      addCandidate(s, id, text, cfg);
      return { ok: true, id, sessionId: sessionId || lastSessionId || '__default__' };
    },
    initialReview({ sessionId, id, review } = {}) {
      const s = getState(sessionId);
      const r = recordInitialResult(s, id, review, cfg);
      s.lastReviewAt = r; 
      return { ok: true, id, passed: r.passed, reasons: r.reasons, status: r.candidate?.status || 'unknown' };
    },
    applyToolResult({ sessionId, toolName, toolCallId, content, isError } = {}) {
      const s = getState(sessionId);
      return s;
    },
    rank(sessionId) {
      const s = getState(sessionId);
      return rankCandidates(s).map(publicCandidate);
    },
    metaReview({ sessionId } = {}) {
      const s = getState(sessionId);
      s.iter += 1;
      s.critique = summarizeMetaReview(s, cfg) || '';
      return { critique: s.critique, iteration: s.iter };
    },
    applyMatch({ sessionId, aId, bId, winnerId } = {}) {
      const s = getState(sessionId);
      const r = applyMatchResult(s, { aId, bId, winnerId }, cfg);
      s.matches.push({ aId, bId, winnerId, at: s.iter });
      return { ok: true, result: r };
    },
    getState(sessionId) {
      const s = getState(sessionId);
      return {
        sessionId: sessionId || lastSessionId || '__default__',
        critique: s.critique,
        iteration: s.iter,
        candidates: rankCandidates(s).map(publicCandidate),
      };
    },
    sumaryOf(sessionId) {
      return summarizeMetaReview(getState(sessionId), cfg);
    },
  };

  service.pickWinner = ({ sessionId, aId, bId, winnerId } = {}) => {
    const s = getState(sessionId);
    const r = applyMatchResult(s, { aId, bId, winnerId }, cfg);
    s.matches.push({ aId, bId, winnerId, at: s.iter });
    return { ok: !!r, result: r };
  };
  service.summarizeMetaReview = (sessionId) => service.sumaryOf(sessionId);
  service.sumarizeMetaReview = service.summarizeMetaReview;
  const origServiceGetState = service.getState;
  if (typeof origServiceGetState === 'function') {
    service.getState = (sessionId) => {
      const st = origServiceGetState(sessionId) || {};
      if (st.critique === undefined) st.critique = getState(sessionId).critique;
      return st;
    };
  }

  ctx.provide('evaluationFeedbackService', service);

  /* ----------------------------------------------------------------
   * 四、接入宿主提示组装：把当前 critique 与顶尖/被淘汰状态带给下一轮
   * ---------------------------------------------------------------- */
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 900,
    text: (asemble) => {
      / * 从组装上下文取当前会话，若取不到则用最近操作会话 */
      let sid = null;
      try {
        sid = asemble?.session?.id || asemble?.session?.sessionId;
      } catch (_) {}
      const s = getState(sid || lastSessionId || '__default__');
      const top = rankCandidates(s).filter((c) => c.status !== 'eliminated').slice(0, cfg.maxTop);
      const eliminated = Object.values(s.candidates).filter((c) => c.status === 'eliminated').length;
      const parts = [];
      if (s.critique) parts.push(s.critique);
      if (top.length > 0) {
        parts.push('## 当前保留的顶尖假设（请优先基于它们继续演化）');
        for (const t of top) parts.push('- ' + t.id + '（Elo ' + t.elo + '）：' + (t.text || '').slice(0, 160));
      }
      if (eliminated > 0) parts.push('（本轮已有 ' + eliminated + ' 个候选在初始评审后被淘汰，勿重复其缺陷。）');
      return parts.join('\n');
    },
  });

  /* ----------------------------------------------------------------
   * 五、监听宿主 session/event，采集 tool/call 与 tool/result
   *    并对评审类工具结果自动更新反馈状态
   * ---------------------------------------------------------------- */
  const callIndex = new Map(); // callId -> { sessionId, toolName }

  function sessionIdOf(session, event) {
    return session?.id || session?.sessionId || event?.session?.id || '__default__';
  }

  function handleToolCall(session, event) {
    const data = event?.data || {};
    const callId = data.callId || data.toolCallId || data.id;
    const toolName = data.name || data.toolName || data.tool;
    if (!callId || !toolName) return;
    callIndex.set(callId, { sessionId: sessionIdOf(session, event), toolName });
  }

  function parseToolArgs(content) {
    if (!content) return {};
    if (typeof content === 'object') return content;
    if (typeof content === 'string') {
      try { return JSON.parse(content); } catch (_) { return {}; }
    }
    return {};
  }

  function handleToolResult(session, event) {
    const data = event?.data || {};
    const msg = data.message || data;
    const callId = msg.toolCallId || data.callId || data.toolCallId;
    let toolName = data.toolName || msg.toolName || null;
    let info = callId ? callIndex.get(callId) : null;
    if (!toolName && info) toolName = info.toolName;
    const sid = sessionIdOf(session, event);
    if (!toolName || !data) return;
    if (callId) callIndex.delete(callId);
    /* 仅处理与评价反馈相关的内置前缀工具与宿主显式注册的同名工具 */
    const content = msg.content !== undefined ? msg.content : data.content;
    const isError = msg.isError === true || data.isError === true;
    const text = typeof content === 'string' ? content : JSON.stringify(content || '');
    /* 若结果来自本插件的评审提交工具，则依据参数更新状态 */
    if (toolName === TOOL_PREFIX + 'submit-review') {
      const args = parseToolArgs(msg?.args || data?.args || text);
      const s = getState(sid);
      const id = args?.id;
      if (id) {
        if (args?.stage === 'initial') {
          recordInitialResult(s, id, args?.review || {}, cfg);
      } else if (args?.stage === 'match' || args?.winnerId) {
          // 处理比较结果
          if (args?.aId && args?.bId && args?.winnerId) applyMatchResult(s, args, cfg);
        }
        s.lastReviewAt = { id, toolName, error: isError };
      }
      return;
    }
    /* 收集通用评审类工具结果作为反馈（不强行依赖外部工具） */
    if (toolName === TOOL_PREFIX + 'evaluate') {
      const args = parseToolArgs(msg?.args || data?.args || text);
      const s = getState(sid);
      if (args?.id && args?.review) {
        recordInitialResult(s, args.id, args.review, cfg);
      }
    }
  }

  /* Cordis 事件订阅（内置方法 ctx.on，不写入 inject） */
  const offCall = ctx.on('session/event', (session, event) => {
    try {
      const type = event?.type || '';
      if (type === 'tool/call') {
        handleToolCall(session, event);
        return;
      }
      if (type === 'tool/result') {
        handleToolResult(session, event);
        return;
      }
      if (type === 'session/destroy' || type === 'session/close') {
        const sid = sessionIdOf(session, event);
        sessions.delete(sid);
        if (lastSessionId === sid) lastSessionId = null;
      }
    } catch (_) {
      /* 单个事件解析失败不影响宿主其他监听 */
    }
  });

  if (typeof offCall === 'function') {
    ctx.effect(() => offCall);
  }

  /* ----------------------------------------------------------------
   * 六、注册带前缀的观测/写入工具（唯一参数 def，严禁 { when }）
   * ---------------------------------------------------------------- */

  ctx.tools.register({
    name: TOOL_PREFIX + 'submit-review',
    description: '向评价反馈状态提交一次评审结论：stage=initial 时按阈值过滤候选（不通过即淘汰并降级），通过则进入全文评审与锦标赛；stage=match 时提交 Elo 比较胜负。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 id；省略时由宿主执行上下文推断' },
        id: { type: 'string', description: '候选 id' },
        stage: { type: 'string', enum: ['initial', 'full', 'deep', 'observation', 'match'], description: '评审阶段；initial 为无外部检索的快速过滤，full/deep 为后续深度评审' },
        review: {
          type: 'object',
          properties: {
            correctness: { type: 'number' },
            novelty: { type: 'number' },
            quality: { type: 'number' },
            safety: { type: 'number' },
          },
          required: ['correctness', 'novelty', 'quality', 'safety'],
          description: 'Reflection agent 评分（0..10）',
        },
        aId: { type: 'string' },
        bId: { type: 'string' },
        winnerId: { type: 'string' },
      },
      required: ['id'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const sid = resolveSid(exec, args);
      const s = getState(sid);
      const id = args?.id;
      if (!id) throw new Error('参数缺失：id');
      if (args.stage === 'initial' || (args.stage === undefined && args.review)) {
        const r = recordInitialResult(s, id, args.review || {}, cfg);
        return { ok: true, sessionId: sid, id, stage: 'initial', passed: r.passed, reasons: r.reasons, status: r.candidate?.status || 'unknown' };
      }
      if (args.stage === 'match' || (args.aId && args.bId && args.winnerId)) {
        const a = s.candidates[args.aId]; const b = s.candidates[args.bId];
        if (!a || !b) return { ok: false, reason: 'unknown-candidate', sessionId: sid };
        applyMatchResult(s, { aId: args.aId, bId: args.bId, winnerId: args.winnerId }, cfg);
        s.matches.push({ aId: args.aId, bId: args.bId, winnerId: args.winnerId });
        return { ok: true, sessionId: sid, aElo: a.elo, bElo: b.elo };
      }
      // 其他阶段：仅记录为全文/深度评审，不淘汰
      if (s.candidates[id]) {
        s.candidates[id].status = 'full-review';
        s.candidates[id].reviewHistory.push({ kind: args.stage || 'full', passed: true, reasons: [], at: s.iter });
        return { ok: true, sessionId: sid, id, status: 'full-review' };
      }
      return { ok: false, reason: 'unknown-candidate', sessionId: sid };
    },
  });

  ctx.tools.register({
    name: TOOL_PREFIX + 'submit-candidate',
    description: '向当前会话的锦标赛提交一个候选假设（同名 id 幂等）。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        text: { type: 'string' },
        sessionId: { type: 'string' },
      },
      required: ['id', 'text'],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sid = resolveSid(exec, args);
      const s = getState(sid);
      if (!args?.id || !args?.text) throw new Error('参数缺失：id/text');
      addCandidate(s, args.id, args.text, cfg);
      return { ok: true, sessionId: sid, id: args.id, elo: s.candidates[args.id].elo };
    },
  });

  ctx.tools.register({
    name: TOOL_PREFIX + 'meta-review',
    description: '执行 Meta-review 汇总：统计评审中的共性问题并生成将注入下一轮提示的 critique。',
    parameters: { type: 'object', properties: { sessionId: { type: 'string' } }, required: [] },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sid = resolveSid(exec, args);
      const s = getState(sid);
      s.iter += 1;
      s.critique = summarizeMetaReview(s, cfg) || '';
      return { ok: true, sessionId: sid, critique: s.critique, iteration: s.iter };
    },
  });

  ctx.tools.register({
    name: TOOL_PREFIX + 'get-state',
    description: '读取当前会话评价反馈状态：排名、淘汰情况、critique 与迭代计数。',
    parameters: { type: 'object', properties: { sessionId: { type: 'string' } }, required: [] },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sid = resolveSid(exec, args);
      const s = getState(sid);
      return { ok: true, sessionId: sid, critique: s.critique, iteration: s.iter, candidates: rankCandidates(s).map(publicCandidate) };
    },
  });

  /* 返回 void：Cordis 不允许普通 effect 返回值 */
}
