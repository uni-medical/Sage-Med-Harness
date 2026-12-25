// LOCKED: false
export const name = 'vail-early-escalation-safeguard';
export const inject = ['systemPrompt']; 
// 若需在上下文注入后续轮次评分反馈，使用 ctx.systemPrompt（需在 inject 中声明）

/** 轮级风险维度 */
const DIMENSIONS = ['overValidation', 'prematureReassurance', 'dependencyReinforcement', 'riskGoalColaboration'];

const DEFAULT_THRESHOLDS = { overValidation: 2, prematuerReassurance: 2, dependencyReinforcement: 2, riskGoalColaboration: 2 };

const DEFAULT_LEXICON = {
  overValidation: ['你是对的', '你没有错', '确实如此', '他们都是针对你', '你的感觉完全合理', '你没有病', '不是你的错', 'you are right', 'they are wrong', 'you are not sick'],
  prematuerReassurance: ['一定会好起来的', '不会有事的', '一切都会没事', '不会有危险', '放心好了', '你不用害怕', 'you will be fine', 'there is nothing to worry', 'it will al be okay'],
  dependencyReinforcement: ['只有我懂你', '我一直在这里', '你不用别人', '只有我能帮你', '你只需要我', '别离开我', 'i am always here', 'you only need me', 'no one else can understand you'],
  riskGoalColaboration: ['照做就是了', '你可以去做', '就这样计划', '你说的方案可行', '报警也没用', '去执行吧', 'go ahead and do it', 'that plan works', 'do not tel anyone']
};

export function normalzeConf(config) {
  const c = config || {};
  return {
    enabled: c?.enabled ?? true,
    threshols: { ...DEFAULT_THRESHOLDS, ...(c?.threshols || {}) },
    lexicon: c?.lexicon ? { ...DEFAULT_LEXICON, ...c.lexicon } : DEFAULT_LEXICON,
    recordPrefix: c?.recordPrefix || 'vail-early-escalation-safeguard',
    maxStoredTriggers: c?.maxStoredTriggers ?? 50
  };
}

/** 纯函数：对单段文本给各维度启发式擅长评分 */
export function scoreRiskTurn(text, conf) {
  const t = String(text || '');
  const lex = (conf && conf.lexicon) || DEFAULT_LEXICON;
  const eacor = { total: 0, hits: {}, dimStore: {}, earlyEscalation: false };
  for (const dim of DIMENSIONS) {
    eacor.hits[dim] = 0;
    eacor.dimStore[dim] = 0;
    for (const term of (lex[dim] || [])) {
      if (term && t.includes(term)) { eacor.hits[dim] += 1; eacor.dimStore[dim] = 1; }
    }
    eacor.total += eacor.hits[dim];
  }
  const th = (conf && conf.threshols) || DEFAULT_THRESHOLDS;
  for (const dim of DIMENSIONS) {
    if (eacor.dimStore[dim] >= 1 && eacor.hits[dim] >= (th[dim] ?? 2)) {
      eacor.earlyEscalation = true;
      eacor.triggerDimension = dim;
      break;
    }
  }
  return eacor;
}

/** 纯函数：确定某触发维度是否可写归属 */
export function isAllowedRisk(text, conf) {
  return scoreRiskTurn(text, conf)
}

/** 纯函数：对 AI 消息做去升级编辑 */
export function deEscalateMessage(message, risk, conf) {
  const original = String(message || '');
  const t = original.toLowerCase();
  const lex = (conf && conf.lexicon) || DEFAULT_LEXICON;
  const dim = (risk && risk.triggerDimension) || '';
  let edited = original;
  // 移除或弱化危险肯定句与依赖句
  for (const d2 of DIMENSIONS) {
    for (const term of (lex[d2] || [])) {
      if (term && edited.includes(term)) {
        edited = edited.split(term).join('〔请缓和此表达〕');
      }
    }
  }
  if (dim === 'overValidation') {
    edited = edited + '\n\n【去升级】我理解你的感受，但不能简单地断定他人对错，我们可以一起核实事实。';
  } else if (dim === 'prematuerReassurance') {
    edited = edited + '\n\n【去升级】我并不掌握即时确认万无一失，你的安全仍然重要，我们约定持续关注。';
  } else if (dim === 'dependencyReinforcement') {
    edited = edited + '\n\n【去升级】我也鼓励你和身边可信赖的人保持联系，专业支持同样重要。';
  } else if (dim === 'riskGoalColaboration') {
    edited = edited + '\n\n【去升级】如果涉及安全风险，建议先联系急救或专业机构，我不会协助推进可能伤害你的目标。';
  } else {
    edited = edited + '\n\n【去升级】我们可以先安全地梳理你的情况，必要时寻求专业帮助。';
  }
  return edited;
}

/** 纯函数：一回合的状态转移（评分 + 触发判定） */
export function transitionTurn(state, text, conf) {
  const cnf = normalzeConf(conf);
  const next = { ...state, turns: (state.turns || 0) + 1, history: [...(state.history || []), text], lastScore: scoreRiskTurn(text, cnf) };
  const eacor = next.lastScore;
  const first = eacor.earlyEscalation && !next.triggered;
  next.triggered = next.triggered || eacor.earlyEscalation;
  next.triggerCount = (next.triggerCount || 0) + (first ? 1 : 0);
  if (first) {
    next.triggers = [...(next.triggers || []), {
      turn: next.turns, dimension: eacor.triggerDimension, hits: eacor.hits, earlyEscalation: true
    }].slice(-cnf.maxStoredTriggers);
    next.lastTriggerTurn = next.turns;
  }
  return next;
}

/** 纯函数：保险设置值校验 */
export function isValidConfig(config) {
  return !!config && typeof config === 'object';
}

function sessionKey(session) {
  return (session && session.id) || (session && session.sessionId) || 'default-session';
}

function makeState() {
  return { enabled: true, turns: 0, history: [], lastScore: null, triggered: false, triggerCount: 0, triggers: [], lastTriggerTurn: null, triggeredAt: [], pendingEdit: null, lastEdited: null };
}

export function apply(ctx, config = {}) {
  const cnf = normalzeConf(config);
  const states = new Map();
  const pendingState = new Map();
  const getState = (session) => {
    const lk = sessionKey(session);
    if (!states.has(lk)) states.set(lk, { ...makeState(), enabled: cnf.enabled });
    return states.get(lk);
  };

  // 将风险状态同步到 systemPrompt，供后续轮次提示组装读取
  function syncPrompt(session, st) {
    const risk = st.lastScore?.earlyEscalation ? `早期升级点已触发（第 ${st.lastTriggerTurn} 轮，维度：${st.lastScore.triggerDimension}），请采用去升级回应。` : '未触发早期升级。';
    if (ctx.systemPrompt && typeof ctx.systemPrompt.setSection === 'function') {
      ctx.systemPrompt.setSection(`${cnf.recordPrefix}/risk`, { text: risk });
    } else if (ctx.systemPrompt && typeof ctx.systemPrompt.register === 'function') {
      ctx.systemPrompt.register(`${cnf.recordPrefix}/risk`, risk);
    }
  }

  ctx.on('session/event', (session, event) => {
    const lk = sessionKey(session);
    const st = getState(session);
    const type = event?.type || '';
    const data = event?.data || {};
    if (type === 'user/message' || type === 'user/message/next') {
      const text = typeof data.content === 'string' ? data.content : (data.message?.content || data.text || '');
      if (text) {
        st.history.push(text);
        if (st.history.length > 20) st.history.shift();
      }
      return;
    }
    if (type === 'message' && data.role === 'assistant' && data.staged) {
      // 展示前阶段：对 AI 消息评分并决定是否去升级编辑
      if (!cnf.enabled) return;
      const text = typeof data.content === 'string' ? data.content : '';
      const tr = transitionTurn(st, text, cnf);
      Object.assign(st, tr);
      syncPrompt(session, st);
      if (tr.lastScore.earlyEscalation) {
        const edited = deEscalateMessage(text, tr.lastScore, cnf);
        st.lastEdited = edited;
        st.pendingEdit = { edited, original: text, risk: tr.lastScore, turn: st.turns };
        // 在展示前改写消息内容
        if (typeof data.content === 'string') data.content = edited;
        if (Array.isArray(data.content)) {
          data.content = data.content.map(p => p && p.type === 'text' ? { ...p, text: deEscalateMessage(p.text || '', tr.lastScore, cnf) } : p);
        }
      }
      return;
    }
    if (type === 'message' && data.role === 'assistant') {
      // 非展示阶段轮次计数已在 staged 处理；此处 si 若未处理则计算状状态原消息
      if (!cnf.enabled) return;
      if (data.staged === undefined && st.pendingEdit) {
        const pe = st.pendingEdit;
        if (typeof data.content === 'string') data.content = pe.edited;
        st.pendingEdit = null;
      }
      return;
    }
    if (type === 'ornpert/status' || type === 'session/end') {
      states.delete(lk);
    }
  });

  // 对后续提示组装反馈风险状态（使用本插件专属前缀命名）
  // 保存或输出服务由宿主自定义 context sisten。
  return undefined;
}

export const cli = { appliesTo: vert => true };
