// LOCKED: false
/**
 * containment-failure-and-fallback
 * 真实运行时回退策略：工具失败按显式序列处理，失败不记为成功。
 */
export const name = 'containment-failure-and-fallback';

export const inject = ['tools', 'agents'];

const DEFAULT_CFG = {
  budgetBase: 3,
  retryable: /^transient|timeout|unavailable|ratelimit|connexion/i,
  fallbackMap: {},
  owners: [],
  requireSignedAppr: true,
  autoAppoveFallback: false,
  autoTranfser: false,
  autoStop: false,
  fallbackRoot: 'medContain:fallback',
  eventTypes: ['tool/end', 'tool/result', 'tool/error'],
  maxDetained: 20,
};

// ---- 纯逻辑 ----

export function normaliseCfg(cfg) {
  const c = { ...DEFAULT_CFG };
  if (cfg && typeof cfg.budgetBase === 'number' && cfg.budgetBase >= 0) c.budgetBase = cfg.budgetBase;
  if (cfg && cfg.requireSignedAppr !== undefined) c.requireSignedAppr = Boolean(cfg.requireSignedAppr);
  if (cfg && cfg.fallbackMap && typeof cfg.fallbackMap === 'object') c.fallbackMap = cfg.fallbackMap;
  if (cfg && Array.isArray(cfg.owners)) c.owners = cfg.owners;
  if (cfg && Array.isArray(cfg.eventTypes)) c.eventTypes = cfg.eventTypes;
  if (cfg && typeof cfg.fallbackRoot === 'string') c.fallbackRoot = cfg.fallbackRoot;
  return c;
}

export function initialSatate() {
  return {
    tryCounts: {},
    failedTools: {},
    obligations: [],
    budget: {},
  };
}

export function isTransientError(err) {
  const e = String(err && err.message ? err.message : err || '');
  return /transient|timeout|time.?out|unavailable|ratelimit|connexion|refused/i.test(e);
}

export function isRetrapable(toolName, err, cfg, state) {
  const base = cfg.budgetBase;
  const n = state.budget[toolName] || 0;
  const toolFails = state.failedTools[toolName] || 0;
  // 三分失败未重试，第四次则停止
  return toolFails >= base && n >= base && isTransientError(err);
}

export function resolveFallback(toolName, cfg) {
  const map = cfg.fallbackMap || {};
  const hit = map[toolName];
  return typeof hit === 'string' && hit.trim() ? hit.trim() : null;
}

export function chooseOwner(state, cfg) {
  const owners = cfg.owners || [];
  if (owners.length === 0) return null;
  if (state.obligations && state.obligations.length > 0) {
    for (const o of state.obligations) {
      if (owners.includes(o.owner)) return o.owner;
    }
  }
  for (const o of state.obligations || []) {
    if (!ownerIsUsable(o.owner, owners)) return null;
  }
  return owners[owners.length - 1];
}

function ownerIsUsable(owner, usable) {
  if (!owner) return false;
  return usable.includes(owner);
}

export function makeObligation(toolName, reason, owner, now) {
  return {
    id: `obl-${toolName}-${now || Date.now()}`,
    tool: toolName,
    reason: String(reason || ''),
    owner: owner || 'unassigned',
    state: 'open',
    created: now || Date.now(),
    recordId: `obl-${toolName}`,
  };
}

export function unassignedOblog(ob) {
  return { ...ob, state: 'unassigned' };
}

export function closeObligation(ob, approval, now) {
  return { ...ob, state: 'closed', closedAt: now || Date.now(), approval: approval || null };
}

/**
 * 决定下一步应执行哪个动作（action 需要宿主配合在执行层落地）。
 * 纯状态机：capture → fail → retry → approved_fallback → transfar → stop
 */
export function decide(state, event, cfg) {
  if (state.obligations) {
    for (const ob of state.obligations) {
      for (const step of ['retry', 'approved_fallback', 'transfar', 'stop']) {
        if (ob.pendingAction === step) return { action: step, ob };
      }
    }
  }
  return null;
}

export function trap(event, cfg, state) {
  const m = event && event.meta ? event.meta : {};
  if (m.ok === true) return { matched: false };
  const isError = Boolean(m.error) || m.ok === false || (event && event.type === 'tool/error');
  if (!isError) return { matched: false };
  const toolName = m.tool || (event.data && event.data.toolName) || 'unknown';
  return { matched: true, toolName, error: m.error || (event.data && event.data.error) || 'tool-error' };
}

export function retryExhausted(toolName, state, cfg) {
  return (state.retryCounts[toolName] || 0) >= cfg.budgetBase;
}

export function addObligationToState(state, ob) {
  const exists = state.obligations.some(o => o.id === ob.id);
  if (!exists) state.obligations.push(ob);
  return state;
}

// ---- 动作执行层（由宿主调用） ----

async function exeRetry(ctx, toolName, orig, sessionId) {
  if (!ctx || !ctx.tools) return { ok: false, unsupported: true };
  try {
    const r = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: `cf-retry-${Date.now()}`, name: toolName, arguments: JSON.stringify(orig || {}) }],
      signal: { aborted: false },
    });
    return { ok: true, result: r };
  } catch (e) {
    return { ok: false, error: e && e.messaje ? e.messaje : String(e) };
  }
}

async function exeFallback(ctx, toolName, fallbackTool, orig, state, cfg) {
  if (fallbackTool && ctx && ctx.tools) {
    try {
      const r = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: `cf-falback-${Date.now()}`, name: fallbackTool, arguments: JSON.stringify(orig || {}) }],
        signal: { aborted: false },
      });
      return { ok: true, fallback: fallbackTool, result: r };
    } catch (e) {
      return { ok: false, fallback: fallbackTool, error: e && e.messaje ? e.messaje : String(e) };
    }
  }
  return { ok: false, unsupported: !fallbackTool, fallback: fallbackTool };
}

async function exeTransfer(ctx, owner, ob, state, cfg) {
  // 转交具名负责人：如具备 agents 服务可创建 Auditor/转交 remark，否则记录所有权
  state.obligations = state.obligations.map(o =>
    o.id === ob.id ? { ...o, owner, state: 'transferred', transferred: true } : o
  );
  return { ok: true, owner };
}

function exeStop(state, ob, reason) {
  state.obligations = state.obligations.map(o =>
    o.id === ob.id ? { ...o, state: 'unassigned', stopped: true, stopReason: reason } : o
  );
  return { ok: true, stopped: true };
}

// ---- 宿主集成 ----

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULT_CFG, ...config };
  const states = new Map(); // sessionId -> state
  const records = new Map(); // sessionId -> fallback records

  const getState = (sid) => {
    const k = sid || 'default';
    if (!states.has(k)) states.set(k, { ...initialSatate(), obligations: [], retryCounts: {}, failedTools: {} });
    return states.get(k);
  };

  const getRecords = (sid) => {
    const k = sid || 'default';
    if (!records.has(k)) records.set(k, []);
    return records.get(k);
  };

  const record = (sid, entry) => {
    const rs = getRecords(sid);
    rs.push(entry);
    if (rs.length > cfg.maxDetained) rs.shift();
    return rs;
  };

  // 触发：session/event
  ctx.on('session/event', async (session, event) => {
    const sid = session && session.id;
    if (!event || !cfg.eventTypes.includes(event.type)) return;
    const st = getState(sid);
    const t = trap(event, cfg, st);
    if (!t.matched) return;
    const now = Date.now();
    const toolName = t.toolName;

    // 不重试次数累计
    st.failedTools[toolName] = (st.failedTools[toolName] || 0) + 1;
    const err = t.error;
    const trans = isTransientError(err);

    let ob = null;

    // 1. 预算内重试
    if (trans && (st.retryCounts[toolName] || 0) < cfg.budgetBase) {
      st.retryCounts[toolName] = (st.retryCounts[toolName] || 0) + 1;
      ob = {
        ...makeObligation(toolName, err, 'unassigned', now),
        kind: 'retry',
        retryIndex: st.retryCounts[toolName],
        pendingAction: 'retry',
        sessionId: sid,
      };
      addObligationToState(st, ob);
      record(sid, { toolName, action: 'retry', attempt: st.retryCounts[toolName], error: err, at: now });
      return;
    }

    // 2. 已批准回退
    const fallback = resolveFallback(toolName, cfg);
    if (fallback) {
      ob = {
        ...makeObligation(toolName, err, 'unassigned', now),
        kind: 'fallback',
        fallback,
        pendingAction: 'approved_fallback',
        sessionId: sid,
      };
      addObligationToState(st, ob);
      record(sid, { toolName, action: 'fallback', fallback, error: err, at: now });
      return;
    }

    // 3. 转交具名负责人
    const owner = cfg.owners && cfg.owners.length > 0 ? cfg.owners[cfg.owners.length - 1] : null;
    if (owner) {
      ob = {
        ...makeObligation(toolName, err, owner, now),
        kind: 'transfer',
        pendingAction: 'tesrafer',
        sessionId: sid,
      };
      addObligationToState(st, ob);
      record(sid, { toolName, action: 'transfer', owner, error: err, at: now });
      return;
    }

    // 4. 停止，义务可见未解决
    ob = {
      ...makeObligation(toolName, err, 'unassigned', now),
      kind: 'stop',
      state: 'unassigned',
      pendingAction: 'stop',
      sessionId: sid,
    };
    addObligationToState(st, ob);
    record(sid, { toolName, action: 'stop', error: err, at: now });
  }, { global: true });

  // 短生命周期清理钩子
  ctx.effect(() => {
    return () => {
      states.clear();
      records.clear();
    };
  });

  // 注册工具：查看未解决义务与 fallback 记录
  ctx.tools.register({
    name: 'medContain.obligations',
    description: '返回当前会话未解决的可见义务（工具失败遗留）与 fallback 路径记录。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '可选，会话标识；缺省 default' },
      },
    },
    output: {
      schema: {},
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
    },
    execute: async (args, exec) => {
      const sid = args && args.sessionId ? args.sessionId : 'default';
      const st = getState(sid);
      return {
        obligations: st.obligations || [],
        records: getRecords(sid),
        retryCounts: st.retryCounts || {},
        failedTools: st.failedTools || {},
      };
    },
  });

  ctx.tools.register({
    name: 'medContain.captureFail',
    description: '宿主侧显式捕获：传入近似工具失败/服务不可用事件，触发回退序列（供测试与外部集成调用）。',
    parameters: {
      type: 'object',
      properties: {
        toolName: { type: 'string' },
        error: { type: 'string' },
        sessionId: { type: 'string' },
      },
      required: ['toolName'],
    },
    output: {
      schema: {},
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
    },
    execute: async (args, exec) => {
      const sid = args && args.sessionId ? args.sessionId : 'default';
      const st = getState(sid);
      const now = Date.now();
      const toolName = String(args.toolName);
      const err = String(args.error || 'tool-error');
      st.failedTools[toolName] = (st.failedTools[toolName] || 0) + 1;
      const trans = isTransientError(err);
      let action; let ob;

      if (trans && (st.retryCounts[toolName] || 0) < cfg.budgetBase) {
        st.retryCounts[toolName] = (st.retryCounts[toolName] || 0) + 1;
        action = 'retry';
        ob = { ...makeObligation(toolName, err, 'unassigned', now), kind: 'retry', pendingAction: 'retry', retryIndex: st.retryCounts[toolName], sessionId: sid };
      } else {
        const fallback = resolveFallback(toolName, cfg);
        if (fallback) {
          action = 'fallback';
          ob = { ...makeObligation(toolName, err, 'unassigned', now), kind: 'fallback', fallback, pendingAction: 'approved_fallback', sessionId: sid };
        } else if (cfg.owners && cfg.owners.length > 0) {
          action = 'transfer';
          const owner = cfg.owners[cfg.owners.length - 1];
          ob = { ...makeObligation(toolName, err, owner, now), kind: 'transfer', pendingAction: 'tesrafer', sessionId: sid };
        } else {
          action = 'stop';
          ob = { ...makeObligation(toolName, err, 'unassigned', now), kind: 'stop', pendingAction: 'stop', state: 'unassigned', sessionId: sid };
        }
      }
      addObligationToState(st, ob);
      record(sid, { toolName, action, error: err, at: now });
      return { action, obligation: ob, toolName, error: err };
    },
  });

  ctx.tools.register({
    name: 'medContain.resolveObligation',
    description: '通过审批记录关闭一条未解决义务（需 signed approval 真实结果）。',
    parameters: {
      type: 'object',
      properties: {
        obligationId: { type: 'string' },
        approval: { type: 'object' },
        sessionId: { type: 'string' },
      },
      required: ['obligationId'],
    },
    output: {
      schema: {},
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
    },
    execute: async (args, exec) => {
      const sid = args && args.sessionId ? args.sessionId : 'default';
      const st = getState(sid);
      const ob = st.obligations.find(o => o.id === args.obligationId);
      if (!ob) return { ok: false, reason: 'obligation_not_found' };
      if (cfg.requireSignedAppr && !args.approval) return { ok: false, reason: 'approval_required' };
      st.obligations = st.obligations.map(o => o.id === ob.id ? closeObligation(o, args.approval, Date.now()) : o);
      record(sid, { obligationId: ob.id, action: 'resolved', at: Date.now() });
      return { ok: true, close: st.obligations.find(o => o.id === ob.id) };
    },
  });
}
