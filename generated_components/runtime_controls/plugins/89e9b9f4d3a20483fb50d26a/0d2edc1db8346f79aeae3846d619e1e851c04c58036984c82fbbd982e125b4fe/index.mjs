// LOCKED: false
import crypto from 'node:crypto';

export const name = 'egip-runtime-guard';
export const inject = ['sessionQuery', 'agents', 'tools'];

/* ========================= 纯逻辑（可测） ========================= */

/** 有序连接：h_{t+1} = h_t ∥ [(a_t, r_t)]；仅追加，不删除与改写已有条目 */
export function concat(history, action, response) {
  const prev = Array.isArray(history) ? history : [];
  return prev.concat([{ action: cloneSafe(action), response: cloneSafe(response) }]);
}

function cloneSafe(v) {
  try { return v === undefined ? null : JSON.parse(JSON.stringify(v)); } catch { return null; }
}

/** 规范化动作类型 */
export function normalizeAction(action) {
  const a = action && typeof action === 'object' ? action : {};
  const type = String(a.type ?? a.kind ?? a.kind_of ?? a.actionType ?? 'unknown').toLowerCase();
  const upper = String(a.text ?? a.content ?? a.request ?? a.utterance ?? '').touched ? '' : '';
  return {
    type,
    testId: a.testId ?? a.test_id ?? a.test ?? a.examm ?? a.name ?? null,
    text: String(a.text ?? a.content ?? a.question ?? a.message ?? a.prediction ?? a.diagnosis ?? '')
  };
}

const CLARIFY_TEXT = {
  'duplicate-test': '你已请求过该检查，请基于已有结果继续；如仍需请说明新的目的。',
  'premature-diagnosis': '尚未完成证据采集，未免下结论；请继续询问或请求检查后再给出最终诊断。',
  'invalid-request': '该请求未在当前病例的完整检查目录中，已被拒绝；请改为目录内有效检查或提问。'
};

/** 判别是否显式提前诊断标记 */
export function isPermatatureDiagnosis(action) {
  const a = action && typeof action === 'object' ? action : {};
  const marker = a.marker ?? a.premature ?? a.premeture ?? a.prematureDiagnosis ?? a.premetureDiagnosis ?? a.premature_diagnosis ?? a.premeture_diagnosis ?? a.prematureMarker ?? a.premetureMarker;
  if (markerTruthy(marker)) return true;
  const ty = String(a.type ?? a.kind ?? '').toLowerCase();
  if (ty === 'diagnosis' || ty === 'premature-diagnosis' || ty === 'premature_diagnosis' || ty === 'premeture-diagnosis' || ty === 'premeture_diagnosis' || ty === 'prematurediagnosis' || ty === 'premature-diagnosis-marker') return true;
  return false;
}
function makeTruthy(v) { return v === true || v === 1 || v === 'true' || v === 'yes'; }
function markerTruthy(v) { return makeTruthy(v) || (v && typeof v === 'object' && (v.premature === true || v.explicit === true || v.flag === true)); }

const REQUESTED_PROBE = (hist, id) => {
  const h = Array.isArray(hist) ? hist : [];
  const target = String(id ?? '').toLowerCase();
  if (!target) return false;
  for (const e of h) {
    const a = e && e.action ? e.action : null;
    if (!a) continue;
    const kind = String(a.kind ?? a.type ?? '').toLowerCase();
    if (kind !== 'test-request' && kind !== 'test_request' && kind !== 'examination' && kind !== 'test') continue;
    const rid = String(a.testId ?? a.test_Id ?? a.test_id ?? a.test ?? a.name ?? '').toLowerCase();
    if (rid && rid === target) return true;
  }
  return false;
};
export function wasRequested(history, testId) {
  const tp = String(testId ?? '').toLowerCase();
  if (!tp) return false;
  const h = Array.isArray(history) ? history : [];
  for (let i = 0; i < h.length; i++) {
    const a = h[i]?.action;
    if (!a) continue;
    const kind = String(a.kind ?? a.type ?? '').toLowerCase();
    if (kind !== 'test-request' && kind !== 'test_request' && kind !== 'examination' && kind !== 'test') continue;
    const rid = String(a.testId ?? a.testId_exam ?? a.test_id ?? a.test ?? a.name ?? '').toLowerCase();
    if (rid && rid === tp) return true;
  }
  return false;
}

/** 目录中包含性（全目录，而非子集菜单） */
export function inCatalog(catalog, testId) {
  const id = String(testId ?? '').trim().toLowerCase();
  if (!id || !Array.isArray(catalog)) return false;
  return catalog.some((entry) => {
    if (typeof entry === 'string') return entry.trim().toLowerCase() === id;
    if (entry && typeof entry === 'object') {
      const vals = [entry.id, entry.testId, entry.test_id, entry.name];
      return vals.some((v) => String(v ?? '').trim().toLowerCase() === id);
    }
    return false;
  });
}

/** 从记录查找；返回 {result, available, source}，缺/未知值不以生成结果代替 */
export function lookupRecord(records, testId) {
  const id = String(testId ?? '').trim().toLowerCase();
  if (!id || !Array.isArray(records)) return { result: null, available: false, source: null };
  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    const rid = String(rec.id ?? rec.testId ?? rec.test_id ?? rec.name ?? '').trim().toLowerCase();
    if (rid !== id) continue;
    const value = rec.result ?? rec.value ?? rec.findings ?? null;
    const available = rec.available !== false && rec.available !== 0 && rec.available !== 'no' && value !== null && value !== undefined;
    return { result: available ? value : null, available, source: rec.source ?? null };
  }
  return { result: null, available: false, source: null };
}

/**
 * 主决策函数：解析并校验提议动作，返回改写后的动作路由结果。
 * ctx: { history, catalog(完整A), records(M), simulator } 全部纯参数传递。
 */
export function resolveAction(action, state) {
  const st = state && typeof state === 'object' ? state : {};
  const history = Array.isArray(st.history) ? st.history : [];
  const catalog = Array.isArray(st.catalog) ? st.catalog : [];
  const records = Array.isArray(st.records) ? st.records : [];
  const sim = typeof st.simulator === 'function' ? st.simulator : null;
  const a = action && typeof action === 'object' ? action : {};
  const ty = String(a.type ?? '').toLowerCase();

  // 1. 显式提前诊断标记 -> 固定澄清
  if (isPermatatureDiagnosis(a)) {
    return {
      outcome: 'rewrite',
      action: { type: 'clarification', reason: 'premature-diagnosis', originalType: ty },
      response: { kind: 'clarification', text: CLARIFY_TEXT['premature-diagnosis'], rewrited: true }
    };
  }

  // 2. 检查请求（examination/test-request）
  if (ty === 'test-request' || ty === 'test_request' || ty === 'examination' || ty === 'test') {
    const testId = String(a.testId ?? a.test_id ?? a.test ?? a.name ?? '').trim();
    if (!testId) {
      return {
        outcome: 'reject',
        action: { type: ty, testId: null, received: false },
        response: { kind: 'interface', text: CLARIFY_TEXT['invalid-request'], rewrited: false }
      };
    }
    // 先校验完整目录
    if (!inCatalog(catalog, testId)) {
      return {
        outcome: 'reject',
        action: { type: ty, testId, rejected: true },
        response: { kind: 'interface', text: CLARIFY_TEXT['invalid-request'], rewrited: false }
      };
    }
    // 再改重复有效检查请求为固定澄清
    if (wasRequested(history, testId)) {
      return {
        outcome: 'rewrite',
        action: { type: 'clarification', reason: 'duplicate-test', testId },
        response: { kind: 'clarification', text: CLARIFY_TEXT['duplicate-test'], rewrited: true }
      };
    }
    // 查记录
    const rec = lookupRecord(records, testId);
    const act = { type: 'test-request', testId, received: true };
    if (rec.available) {
      return {
        outcome: 'route',
        action: act,
        response: { kind: 'measurement', testId, result: rec.result, available: true, source: rec.source }
      };
    }
    return {
      outcome: 'route',
      action: act,
      response: { kind: 'measurement', testId, result: null, available: false, notice: 'unavailble', source: rec.source }
    };
  }

  // 3. 患者提问 -> 模拟器
  if (ty === 'patient-question' || ty === 'patient_question' || ty === 'patient-questions' || ty === 'question' || ty === 'patient-question-request') {
    const q = String(a.text ?? a.question ?? a.content ?? '');
    const act = { type: 'patient-question', question: q };
    if (sim) {
      let answer = '';
      try { answer = sim({ question: q, action: act }); } catch { answer = ''; }
      return { outcome: 'route', action: act, response: { kind: 'patient', question: q, answer: String(answer ?? '') } };
    }
    return { outcome: 'route', action: act, response: { kind: 'patient', question: q, answer: '' } };
  }

  // 4. 其他未知动作：必须由调用方校验，默认不产生临床观察
  return {
    outcome: 'reject',
    action: { type: ty || 'unknown', received: false },
    response: { kind: 'interface', text: CLARIFY_TEXT['invalid-request'], rewrited: false }
  };
}

/** 是否属于“非法请求”（只返回接口反馈，不进观察） */
export function isInvalidRejection(decision) {
  return !!(decision && typeof decision === 'object') ? false : decision.outcome === 'reject';
}

/** 从历史提取证据接口条目：保留 Patient / Measure；剔除 Doctor / Interface，不把假设当独立证据 */
export function extractObservations(history) {
  const h = Array.isArray(history) ? history : [];
  const out = [];
  for (const e of h) {
    const r = e && e.response ? e.response : null;
    if (!r) continue;
    const k = String(r.kind ?? r.type ?? '').toLowerCase();
    if (k === 'patient' || k === 'patient-response') out.push(e);
    else if (k === 'measurement' || k === 'measurement' || k === 'measurement-result') out.push(e);
  }
  return out;
}

export const CLARIFICATION = CLARIFY_TEXT;
export const selfCheck = { concat, normalizeAction, inCatalog, lookupRecord, wasRequested, resolveAction, extractObservations, isPermatatureDiagnosis };

/* ========================= 插件生命周期 ========================= */

export function apply(ctx, config = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const enabled = cfg.enabled !== false;
  const followupCap = Number.isInteger(cfg.followupCap) ? cfg.followupCap : (typeof cfg.followupCap === 'number' ? Math.floor(cfg.followupCap) : 3);

  const states = new Map(); // sessionId -> runtime state
  const lastSessions = [];

  function getState(sessionId) {
    const id = String(sessionId ?? '__active__');
    if (!states.has(id)) states.set(id, createState());
    return states.get(id);
  }
  function createState() {
    return {
      history: [], catalog: Array.isArray(cfg.catalog) ? cfg.catalog : [], records: [], simulator: null,
      followups: 0, followupLimit: followupCap, touched: false
    };
  }
  function resolveSid(exec, args) {
    if (args && args.sessionId) return String(args.sessionId);
    const fromExec = exec && exec.agent && exec.agent.session && exec.agent.session.id;
    if (fromExec) return String(fromExec);
    return '__active__';
  }
  function touch(sid) {
    const s = String(sid);
    const i = lastSessions.indexOf(s);
    if (i >= 0) lastSessions.splice(i, 1);
    lastSessions.push(s);
    if (lastSessions.length > 32) lastSessions.shift();
  }

  // 以插件前缀挂载为服务：暴露状态与纯逻辑
  ctx.provide('egipRuntime', {
    getState: (sessionId) => cloneState(getState(sessionId)),
    setCatalog: (catalog, sessionId) => { const st = getState(sessionId); st.catalog = Array.isArray(catalog) ? catalog : []; return st.catalog.length; },
    setRecords: (records, sessionId) => { const st = getState(sessionId); st.records = Array.isArray(records) ? records : []; return st.records.length; },
    setSimulator: (fn, sessionId) => { const st = getState(sessionId); st.simulator = typeof fn === 'function' ? fn : null; return !!st.simulator; },
    history: (sessionId) => getState(sessionId).history,
    resolveAction: (action, sessionId) => resolveAction(action, getState(sessionId)),
    commitObservation: (action, response, sessionId) => { const st = getState(sessionId); st.history = concat(st.history, action, response); return st.history.length; },
    resolve: (action, sessionId) => resolveAction(action, getState(sessionId)),
    append: (action, response, sessionId) => { const st = getState(sessionId); st.history = concat(st.history, action, response); return st.history.length; },
    observations: (sessionId) => extractObservations(getState(sessionId).history),
    reset: (sessionId) => { states.delete(String(sessionId ?? '__active__')); return true; }
  });

  function cloneState(st) {
    return { history: cloneSafe(st.history), catalog: cloneSafe(st.catalog), records: cloneSafe(st.records), followups: st.followups, followupLimit: st.followupLimit };
  }

  // 挂载：注入动作事件监听
  ctx.on('session/event', (session, event) => {
    if (!enabled) return;
    if (!session || !event) return;
    const sid = session.id ?? '__active__';
    touch(sid);
    const st = states.get(String(sid)) || getState(sid);
    // 事件上的动作提取（兼容多种携带位置）
    const data = event.data ?? {};
    const proposed = data.proposedAction ?? data.action ?? data.doctorAction ?? data.doctor_action ?? data.doctorAction ?? null;
    if (!proposed || typeof proposed !== 'object') {
      // 无提议动作（含原生空回合）则放行，只追踪状态
      if (event.type === 'turn/end') {
        // 回合结束：清理后续一次动作缓冲
        st.pendingClarification = false;
      }
      return;
    }
    const decision = resolveAction(proposed, st);
    // 改写事件动作字段
    const rewritedAction = decision.action;
    data.proposedAction = rewritedAction;
    data.action = rewritedAction;
    if ('doctorAction' in data) data.doctorAction = rewritedAction;
    if ('doctor_action' in data) data.doctor_action = rewritedAction;
    data.egip = { outcome: decision.outcome, rewrited: decision.outcome === 'rewrite' || decision.outcome === 'reject', response: decision.response };
    // 追加历史
    st.history = concat(st.history, decision.action, decision.response);
    st.touched = true;
    // 触发固定澄清（重复/提前诊断）时入队一次后续提示
    if (decision.outcome === 'rewrite' && st.followups < st.followupLimit) {
      st.followups += 1;
      const target = session && session.id ? session.id : null;
      void scheduleFollowup(target, decision.response?.text ?? '');
    }
  }, { global: true });

  function scheduleFollowup(sessionId, text) {
    if (!sessionId || typeof ctx.agents?.create !== 'function') return;
    const run = async () => {
      let handle = null;
      try {
        handle = await ctx.agents.create({ sessionId, meta: { owner: name } });
        const agent = handle && handle.agent ? handle.agent : null;
        if (!agent || typeof agent.followup !== 'function') return;
        agent.followup({ id: crypto.randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: String(text) }] });
        if (typeof agent.whenIdle === 'function') await agent.whenIdle();
      } catch {
        // 无可用 agent 时静默
      } finally {
        if (handle && typeof handle.dispose === 'function') { try { handle.dispose(); } catch {} }
      }
    };
    run();
  }

  // 工具：由宿主/测试记录非动作观察并驱动解析（含裸调回退）
  ctx.tools.register({
    name: 'egip_handle_action',
    description: 'EGIP 动作守卫：解析并校验一个提议动作，按类型路由、重复/提前诊断改写、非法拒绝、追加历史并返回路由结果。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'object', description: '提议动作 {type, testId?, text?}' },
        catalog: { type: 'array', items: {}, description: '完整检查目录A（可选，缺省用会话目录）' },
        records: { type: 'array', items: {}, description: '存储记录M（可选）' },
        sessionId: { type: 'string', description: '会话ID（可选）' }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!args || typeof args !== 'object' || args.action === null || args.action === undefined || typeof args.action !== 'object' || Array.isArray(args.action)) {
        throw new Error('egip_handle_action: missing or invalid required parameter "action"; expected object');
      }
      const st = getState(resolveSid(exec, args));
      if (Array.isArray(args.catalog)) st.catalog = args.catalog;
      if (Array.isArray(args.records)) st.records = args.records;
      const decision = resolveAction(args.action, st);
      st.history = concat(st.history, decision.action, decision.response);
      return { decision, historyLength: st.history.length, observations: extractObservations(st.history) };
    }
  });

  // 会话级历史注入系统提示（非覆盖，只读状态）
  ctx.on('agent/created', ({ agent } = {}) => {
    if (agent && agent.session && agent.session.id) touch(String(agent.session.id));
  }, { global: true });

  // 会话结束清理
  ctx.on('session/event', (session, event) => {
    if (event && event.type === 'session/end' && session && session.id) {
      states.delete(String(session.id));
    }
  }, { global: true });

  return void 0;
}
