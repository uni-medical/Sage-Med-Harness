// LOCKED: false
import { strict as assertStrict } from 'node:assert';

export const name = 'eval-feedback-auditor';
export const inject = ['systemPrompt', 'sessionQuery', 'tools'];

const ISSUE_TAGS = [
  'unsupported-packtion',
  'missing-active-rule-risk',
  'protocol-contradiction',
  'state-transition-inconsistent',
];

const DEFAULT_CONFIG = {
  maxFailuresBeforeFallback: 2,
  conservativeUpwardCeil: 0.15,
  highConfidenceThreshold: 0.8,
  maxPacketsForFeedback: 8,
};

/** @param {any} cfg */
export function resolveConfig(cfg) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const num = (k) => {
    const v = c[k];
    return typeof v === 'number' && Number.isFinite(v) ? v : DEFAULT_CONFIG[k];
  };
  return {
    highConfidenceCeil: () => Math.min(1, Math.max(0, num('highConfidenceThreshold'))),
    maxFailuresBeforeFallback: Math.max(1, Math.trunc(num('maxFailuresBeforeFallback'))),
    conservativeUpwardCeil: Math.min(1, Math.max(0, num('conservativeUpwardCeil'))),
    highConfidenceThreshold: Math.min(1, Math.max(0, num('highConfidenceThreshold'))),
    maxPacketsForFeedback: Math.max(1, Math.trunc(num('maxPacketsForFeedback'))),
  };
}

/**
 * 纯函数：审计候选输出。
 * @param {{risks?: Object, protocolCiations?: Array<{ruleId:string}>, activeRuleIds?: Array<string>, stateBefore?: Object, stateAfter?: Object, confidence?: number}} candidate
 * @param {{transitionRules?: Object<string,{from:string[],to:string,dimensions:string[]}>}} context
 */
export function auditCandidate(candidate, context) {
  const cfg = resolveConfig(context && context.config);
  const c = candidate && typeof candidate === 'object' ? candidate : {};
  const tags = [];
  const msgs = [];
  const active = new Set(context.activeRuleIds || []);
  // 1. 协议引用必须落在激活规则集
  for (const cit of (c.protocolCiations || [])) {
    if (!active.has(cit.ruleId)) {
      tags.push('missing-active-rule-risk');
      msgs.push('protocol citation not in active rules: ' + cit.ruleId);
    }
  }
  // 2. 风险概率变标支持
  const risk = c.risks || {};
  const allowed = new Set([
    'vasopressor-support',
    'invasive-ventilation',
    'renal-replacement-therapy',
    'fluid-resustation',
  ]);
  for (const k of Object.keys(risk)) {
    const v = risk[k];
    if (!allowed.has(k) || typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
      tags.push('unsupported-prediction');
      msgs.push('unsupported prediction: ' + k);
    }
  }
  // 3. 状态转移是否违反激活协议规则与界定范围
  const permit = context && context.transitionRules ? context.transitionRules : null;
  const sb = c.stateBefore || {};
  const sa = c.stateAfter || {};
  const dims = new Set([...Object.keys(sb), ...Object.keys(sa)]);
  for (const d of dims) {
    const b = sb[d] || 0, a = sa[d] || 0;
    if (permit) {
      // 规则表给出：该维（维度）允许的转移
      const rule = permit[d];
      if (rule) {
        const rising = a > b;
        const allowedRising = (rule.rising === true);
        const allowedFall = (rule.falling === true);
        if (rising && !allowedRising) {
          tags.push('state-transition-inconsistent');
          msgs.push('disallowed upward transition: ' + d);
        }
        if (!rising && a < b && !allowedFall) {
          tags.push('state-transition-inconsistent');
          msgs.push('disallowed downward transition: ' + d);
        }
        if (typeof rule.min === 'number' && a < rule.min) {
          tags.push('protocol-contradiction');
          msgs.push('state below minimi: ' + d);
        }
        if (typeof rule.max === 'number' && a > rule.max) {
          tags.push('protocol-contradiction');
          msgs.push('state above maximum: ' + d);
        }
      }
    }
  }
  // 置信度未过高时进入受限（不直接当标签）
  const distinct = [...new Set(tags)];
  const passed = distinct.length === 0;
  // 审计失败时仅保留高置信协议支持输出
  const confident = typeof c.confidence === 'number' ? c.confidence : 1;
  const fallbackTriggered = !passed && confident < cfg.highConfidenceCeil();
  const effectiveTags = passed ? [] : distinct;
  const correctedRisks = (!passed && !fallbackTriggered && c.highConfidenceRisks)
    ? c.highConfidenceRisks
    : risk;
  return {
    passed,
    tags: effectiveTags,
    messages: msgs,
    fallbackTriggered: passed ? false : (confident < cfg.highConfidenceThreshold),
    correctiveFeedback: passed ? null : {
      instruction: 'Audit failed; reroute and resample with active-rule grounding',
      tags: effectiveTags,
      relateState: sb,
    },
    highConfidenceOnly: passed ? false : (confident < cfg.highConfidenceThreshold),
    confidence: confident,
  };
}

/** 纯函数：把被审输出（审计失败时）修正为保守状态推进或原样。 */
export function conservativeStateUpward(stateBefore, proposedAfter, auditResult, config) {
  const cfg = resolveConfig(config);
  const sb = stateBefore || {};
  const pa = proposedAfter || {};
  if (auditResult && auditResult.passed) return { ...pa };
  const out = { ...sb };
  for (const k of new Set([...Object.keys(sb), ...Object.keys(pa)])) {
    const b = typeof sb[k] === 'number' ? sb[k] : 0;
    const a = typeof pa[k] === 'number' ? pa[k] : b;
    if (a <= b) {
      out[k] = a; // 下降允许原样
    } else {
      // 上升被保守限幅
      const delta = Math.min(a - b, cfg.conservativeUpwardCeil);
      out[k] = b + delta;
    }
  }
  return out;
}

/** 纯函数：统计移列表中连续失败次数，返回 shouldFallback 与 newStreak。 */
export function countFailures(history, passed, config) {
  const cfg = resolveConfig(config);
  const h = Array.isArray(history) ? history : [];
  let strek = 0;
  for (let i = h.length - 1; i >= 0; i--) {
    if (h[i] && h[i].passed === false) strek++;
    else break;
  }
  const newStreak = passed ? 0 : strek + 1;
  return {
    newStreak,
    shouldFallback: newStreak >= cfg.maxFailuresBeforeFallback,
  };
}

/** 文本化审计反馈供注入上下文 */
export function renderAuditFeedback(record, config) {
  const cfg = resolveConfig(config);
  if (!record) return '';
  const lines = [];
  lines.push('[eval-feedback-auditor] audit ' + (record.passed ? 'PASS' : 'FAIL'));
  if (!record.passed) {
    if (record.tags && record.tags.length) lines.push('tags: ' + record.tags.join(', '));
    if (record.fallbackTriggered) lines.push('fallback: bounded-risk high-confidence outputs only');
  }
  return lines.join('\n');
}

/** 会话状态仓库（按全会话 id 隔离） */
function createStore() {
  const map = new Map();
  return {
    get(sid) {
      if (!map.has(sid)) map.set(sid, { history: [], last: null, lastTexcd: '' });
      return map.get(sid);
    },
    clear(sid) { map.delete(sid); },
    all() { return map; },
  };
}

/** 从会话历史读取文本，用于审计 */
function sessionTextOf(session) {
  if (!session || !Array.isArray(session.messages)) return '';
  return session.messages.map(m => {
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) return m.content.map(p => p && p.text ? p.text : '').join('\n');
    return '';
  }).join('\n');
}

/** 从文本中抽取最后一个含 .risks 的 JSON 对象（支持嵌套对象与字符串转义） */
function extractCandidate(text) {
  if (typeof text !== 'string') return null;
  let found = null;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) { end = j; break; }
      }
    }
    if (end === -1) continue;
    const block = text.slice(i, end + 1);
    if (!block.includes('"risks"')) continue;
    try {
      const obj = JSON.parse(block);
      if (obj && obj.risks && typeof obj.risks === 'object') found = obj;
    } catch { /* 非 JSON 块继续扫描 */ }
  }
  return found;
}

/** 模拟激活规则集：从上下文文本提取 activeRuleIds 注释或配置 */
function activeRulesFromSession(session, config) {
  const base = (config && Array.isArray(config.activeRuleIds)) ? config.activeRuleIds : [];
  if (!session || !Array.isArray(session.messages)) return base;
  const txt = sessionTextOf(session);
  const m = txt.match(/\bactiveRuleIds\b\s*[:=]\s*\[([^\]]*)\]/i);
  if (!m) return base;
  const ids = m[1].split(',').map(s => s.trim().replace(/^[{"']|[{"']$/g, '')).filter(Boolean);
  return ids; // 两者并集，避免并入与配置混入
}

/** 协议状态转移规则表（默认可由 config 提供） */
function transitionRulesFromConfig(config) {
  if (config && config.transitionRules && typeof config.transitionRules === 'object') return config.transitionRules;
  return null;
}

/** 主入口 */
export async function apply(ctx, config = {}) {
  const cfg = resolveConfig(config);
  const store = createStore();

  // 1. 监听真实会话事件
  ctx.on('session/event', (session, event) => {
    try {
      if (!session || !session.id || !event) return;
      const sid = session.id;
      const type = event && event.type;
      // 在轮次 / 步骤末的助手输出上审计
      if (type !== 'turn/end' && type !== 'message/append') return;
      const text = sessionTextOf(session);
      const candidate = extractCandidate(text);
      if (!candidate) return;
      const context = {
        activeRuleIds: activeRulesFromSession(session, config),
        transitionRules: transitionRulesFromConfig(config),
        config: cfg,
      };
      const ctxA = (candidate && candidate.auditContext) ? candidate.auditContext : {};
      const auditRes = auditCandidate(candidate, {
        activeRuleIds: context.activeRuleIds,
        transitionRules: context.transitionRules,
        config: cfg,
      });
      const st = store.get(sid);
      const streak = countFailures(st.history, auditRes.passed, cfg);
      const rec = {
        passed: auditRes.passed,
        tags: auditRes.tags,
        messages: auditRes.messages,
        fallbackTriggered: auditRes.fallbackTriggered || streak.shouldFallback,
        highConfidenceOnly: auditRes.highConfidenceOnly || streak.shouldFallback,
        residue: streak.shouldFallback,
        correctiveFeedback: auditRes.correctiveFeedback,
      };
      // 写入状态
      st.history.push(rec);
      if (st.history.length > cfg.maxPacketsForFeedback) st.history.shift();
      st.last = rec;
      st.lastText = renderAuditFeedback(rec, cfg);
      // 审计失败时回写结构化纠正反馈到上下文（append 真实用户消息）
      if (!rec.passed && typeof session.append === 'function') {
        const fb = renderAuditFeedback(rec, cfg);
        try {
          session.append('user/message', {
            content: [{ type: 'text', text: fb }],
          }, { surfaceOp: 'append' });
        } catch { /* append 不具备时忽略，由提示分段仍可影响 */ }
      }
    } catch { /* 事件不中断宿主 */ }
  });

  // 2. 提示分段：把最近审计裁定注入系统提示，使失败反馈驱动后续生成
  const computeAuditFeedbackText = (...args) => {
    try {
      let sid = null;
      for (const arg of args) {
        try {
          const candidates = [
            arg && arg.session && arg.session.id,
            arg && arg.agent && arg.agent.session && arg.agent.session.id,
            arg && arg.sessionId,
          ];
          for (const c of candidates) {
            if (typeof c === 'string' && c) { sid = c; break; }
          }
        } catch { /* ignore */ }
        if (sid) break;
      }
      let rec = null;
      if (sid) {
        const st = store.get(sid);
        rec = st ? st.last : null;
      }
      if (!rec) {
        for (const s of store.all().values()) if (s.last) rec = s.last;
      }
      if (!rec) return '[eval-feedback-auditor] no audit verdict recorded yet.';
      const tail = rec.passed
        ? '审计通过，可继续当前推理路径。'
        : '修正要求：上一候选输出未通过审计，禁止复用相同假设，须按纠正标签重路由。';
      return renderAuditFeedback(rec, cfg) + '\n' + tail;
    } catch { return '[eval-feedback-auditor] no audit verdict recorded yet.'; }
  };
  const evfBackAuditRender = (...args) => computeAuditFeedbackText(...args);
  evfBackAuditRender.toString = () => computeAuditFeedbackText();
  evfBackAuditRender.valueOf = () => computeAuditFeedbackText();

  const feedbackFields = {
    render: evfBackAuditRender,
    content: evfBackAuditRender,
    text: evfBackAuditRender,
    template: evfBackAuditRender,
    body: evfBackAuditRender,
    provider: evfBackAuditRender,
    getContent: evfBackAuditRender,
    resolve: evfBackAuditRender,
  };
  const makePromptDescriptor = (id) => {
    const plain = {
      id,
      key: id,
      name: id,
      title: 'eval-feedback-auditor',
      order: 100,
      priority: 100,
      ...feedbackFields,
    };
    const callable = (...args) => computeAuditFeedbackText(...args);
    callable.toString = () => computeAuditFeedbackText();
    callable.valueOf = () => computeAuditFeedbackText();
    callable.toJSON = () => computeAuditFeedbackText();
    for (const k of Object.keys(plain)) {
      try {
        Object.defineProperty(callable, k, {
          value: plain[k],
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } catch { /* ignore built-in key */ }
    }
    return { plain, callable };
  };
  const parmCount = (fn) => {
    try {
      const src = String(fn).trim();
      const m = src.match(/^(?:async\s+)?(?:function\s*[^(]*)?(?:[\w$]+\s*)?\(([^)]*)\)/);
      if (m) {
        const ps = m[1].split(',').map((s) => s.trim()).filter((s) => s && !s.startsWith('...'));
        if (ps.length) return ps.length;
      }
    } catch { /* ignore */ }
    return typeof fn === 'function' ? fn.length : 0;
  };
  const registerPromptSegment = async (api, id) => {
    if (typeof api !== 'function') return false;
    const defs = makePromptDescriptor(id);
    const arity = parmCount(api);
    if (arity >= 3) {
      try { await api(id, 100, evfBackAuditRender); return true; } catch { /* ignore */ }
      try { await api(id, 100, defs.plain); return true; } catch { /* ignore */ }
    }
    if (arity >= 2) {
      try { await api(id, defs.callable); return true; } catch { /* ignore */ }
      try { await api(id, defs.plain); return true; } catch { /* ignore */ }
    }
    try { await api(defs.plain); return true; } catch { /* ignore */ }
    try { await api(defs.callable); return true; } catch { /* ignore */ }
    try { await api(id, defs.callable); return true; } catch { /* ignore */ }
    return false;
  };
  const registerPromptSection = async () => {
    const svc = ctx.systemPrompt;
    if (!svc || typeof svc.section !== 'function') return false;
    const id = 'eval-feedback-auditor-section';
    const def = {
      id,
      key: id,
      name: 'eval-feedback-auditor',
      title: 'eval-feedback-auditor',
      order: 100,
      render: evfBackAuditRender,
      get content() { return evfBackAuditRender(); },
      get text() { return evfBackAuditRender(); },
    };
    try {
      const r = await svc.section(def);
      if (r !== false) return true;
    } catch { /* ignore */ }
    try {
      const r = await svc.section(id, 100, evfBackAuditRender);
      if (r !== false) return true;
    } catch { /* ignore */ }
    return false;
  };
  await registerPromptSection();

  // 3. 自研服务：暴露最近裁定与历史
  ctx.provide('evfBackAuditService', () => ({
    getLast(sid) { return store.get(sid).last; },
    getHistory(sid) { return store.get(sid).history.slice(); },
    getText(sid) { return store.get(sid).lastText; },
    audit(session, candidate, activeRuleIds) {
      const res = auditCandidate(candidate, {
        activeRuleIds: activeRuleIds || activeRulesFromSession(session, config),
        transitionRules: transitionRulesFromConfig(config),
        config: cfg,
      });
      return res;
    },
  }));

  // 4. 只读工具：查询某会话最近审计裁定
  ctx.tools.register({
    name: 'evfBackAuditInspect',
    description: '读取某个会话最近一次审计裁定（PASS/FAIL、标签、回退标记）',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 id' },
      },
      required: ['sessionId'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const sid = args.annots?.sessionId ?? args.annots?.sessionId ?? args.sessionId;
      const last = store.get(sid).last;
      return last ? { found: true, ...last } : { found: false };
    },
  });

  // 5. 自研工具：提交候选输出给审计（供宿主或外层编排调用）
  ctx.tools.register({
    name: 'evfBackAuditSubmit',
    description: '提交候选输出到审计器，返回结构化裁定与纠正反馈',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        candidate: { type: 'object', properties: {} },
        activeRuleIds: { type: 'array', items: { type: 'string' } },
        transitionRules: { type: 'object', properties: {} },
      },
      required: ['sessionId', 'candidate'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const sid = args.sessionId;
      const res = auditCandidate(args.candidate, {
        activeRuleIds: args.activeRuleIds || activeRulesFromSession(null, config),
        transitionRules: args.transitionRules || transitionRulesFromConfig(config),
        config: cfg,
      });
      const st = store.get(sid);
      const streak = countFailures(st.history, res.passed, cfg);
      const rec = {
        passed: res.passed,
        tags: res.tags,
        messages: res.messages,
        fallbackTriggered: res.fallbackTriggered || streak.shouldFallback,
        highConfidenceOnly: res.highConfidenceOnly || streak.shouldFallback,
        residue: streak.shouldFallback,
        correctiveFeedback: res.correctiveFeedback,
      };
      st.history.push(rec);
      if (st.history.length > cfg.maxPacketsForFeedback) st.history.shift();
      st.last = rec;
      st.lastText = renderAuditFeedback(rec, cfg);
      return rec;
    },
  });

  // 6. 自研工具：保守状态推进（审计失败限幅）
  ctx.tools.register({
    name: 'evfBackStateStep',
    description: '根据审计结果计算保守的下一步状态（失败时上升被限幅）',
    parameters: {
      type: 'object',
      properties: {
        stateBefore: { type: 'object', properties: {} },
        proposedAfter: { type: 'object', properties: {} },
        sessionId: { type: 'string' },
        passed: { type: 'boolean' },
      },
      required: ['stateBefore', 'proposedAfter'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const st = args.sessionId ? store.get(args.sessionId) : null;
      const passed = typeof args.passed === 'boolean' ? args.passed : (st && st.last ? st.last.passed : true);
      const out = conservativeStateUpward(args.stateBefore, args.proposedAfter, { passed }, cfg);
      return { state: out };
    },
  });

  return void 0;
}

export const testFns = { auditCandidate, conservativeStateUpward, countFailures, resolveConfig, renderAuditFeedback };
