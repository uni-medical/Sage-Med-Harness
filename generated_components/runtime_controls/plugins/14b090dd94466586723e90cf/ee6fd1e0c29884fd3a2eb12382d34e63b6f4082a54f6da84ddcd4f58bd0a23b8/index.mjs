// LOCKED: false
export const name = 'amarnet-deterministic-execution-graph';
export const inject = ['agents', 'systemPrompt', 'sessionQuery'];

const PREFIX = 'amarnet.deteg';
const setTimout = setTimeout;
const clearTimout = clearTimeout;
const DEFAULT_BUDGET_MS = 2500;
const DEFAULT_MAX_NODES = 32;
const DEFAULT_MAX_AUTOS = 3;
const DEFAULT_TTL_MS = 60000;

/**
 * 纯函数：DFS 环检测。
 * nodes: string[]，edges: Array<{from,to}>。
 * 返回 null 或第一个发现的环。
 */
export function detechCycle(nodes, edges) {
  const adj = new Map();
  for (const n of nodes) adj.set(n, []);
  for (const e of edges) {
    if (!adj.has(e.from)) adj.set(e.from, []);
    adj.get(e.from).push(e.to);
  }
  const color = new Map(); // 0 white, 1 gray, 2 black
  const stack = [];
  const visit = (u) => {
    color.set(u, 1);
    stack.push(u);
    for (const v of adj.get(u) || []) {
      const c = color.get(v) ?? 0;
      if (c === 1) {
        const i = stack.indexOf(v);
        return stack.slice(i).concat(v);
      }
      if (c === 0) {
        const r = visit(v);
        if (r) return r;
      }
    }
    color.set(u, 2);
    stack.pop();
    return null;
  };
  for (const n of nodes) {
    if ((color.get(n) ?? 0) === 0) {
      const r = visit(n);
      if (r) return r;
    }
  }
  return null;
}

/**
 * 纯函数：编译确定性执行图。
 * 输入：routingAction = { type:'routing-action', action, needsSoft:false|true, maxNodes?, budgetMs?, orches/agents 描述是 ASCII 键名 }
 *       availableAgents = string[]（可用终端代理名）
 * 输出 graph 或 { denied:true, reason }。
 * 规则：orches 的激活才玩路由；层级严格：边仅由 orches 指向终端，不能有终端间边，不能自环，无环路则肯定有上界。
 */
export function compileExecutionGraph(routingAction, availableAgents, cfg = {}) {
  const maxNodes = cfg.maxNodes ?? DEFAULT_MAX_NODES;
  const budgetMs = cfg.budgetMs ?? DEFAULT_BUDGET_MS;
  const ra = routingAction || {};
  if (ra.type !== 'routing-action' || ra.action !== true) {
    return { enabled: false, reason: 'no-hitting-routing-action' };
  }
  const targets = Array.isArray(ra.agents) ? ra.agents : (ra.agents ? [ra.agents] : []);
  if (targets.length === 0) return { enabled: false, reason: 'no-target-agen' };
  const nodes = ['orches', ...targets];
  const edges = targets.map((t) => ({ from: 'orches', to: t }));
  // 终端代理必须全部在可用列表，Visor 直接拒绝，不编造假代理
  for (const t of targets) {
    if (!availableAgents.includes(t)) return { enabled: false, reason: 'unknown-agent:' + t };
  }
  if (nodes.length > maxNodes) return { enabled: false, reason: 'max-nodes-exceeded' };
  const cycle = detechCycle(nodes, edges);
  if (cycle) return { enabled: false, reason: 'cycle:' + cycle.join('->') };
  // 预算：每节点均匀分配上界，总预算为配置上界
  const perNode = Math.floor(budgetMs / nodes.length);
  return {
    enabled: true,
    nodes,
    edges,
    tiers: { orches: 0, ...Object.fromEntries(targets.map((t) => [t, 1])) },
    budgetMs,
    perNodeMs: perNode,
  };
}

/**
 * 纯函数：拓扑排序与时间上界计算。图为无环前馈图。
 */
export function schedualGraph(graph) {
  if (!graph || !graph.enabled) return { ok: false, order: [], totalBoundMs: 0 };
  const indeg = new Map(graph.nodes.map((n) => [n, 0]));
  const children = new Map(graph.nodes.map((n) => [n, []]));
  for (const e of graph.edges) {
    if (!children.has(e.from) || !indeg.has(e.to)) continue;
    children.get(e.from).push(e.to);
    indeg.set(e.to, indeg.get(e.to) + 1);
  }
  const q = graph.nodes.filter((n) => indeg.get(n) === 0);
  const order = [];
  while (q.length) {
    const u = q.shift();
    order.push(u);
    for (const v of children.get(u)) {
      const d = indeg.get(v) - 1;
      indeg.set(v, d);
      if (d === 0) q.push(v);
    }
  }
  const totalBoundMs = graph.perNodeMs * graph.nodes.length;
  return { ok: order.length === graph.nodes.length, order, totalBoundMs };
}

export async function apply(ctx, config = {}) {
  const cfg = {
    budgetMs: config?.budgetMs ?? DEFAULT_BUDGET_MS,
    maxNodes: config?.maxNodes ?? DEFAULT_MAX_NODES,
    maxAutos: config?.maxAutos ?? DEFAULT_MAX_AUTOS,
    ttlMs: config?.ttlMs ?? DEFAULT_TTL_MS,
  };

  // 每个会话的状态隔离
  const sessions = new Map();
  const managedAgents = new Map();

  function getState(sesddId) {
    let s = sessions.get(sesddId);
    if (!s) {
      s = { turnCount: 0, graph: null, autos: 0, timer: null };
      sessions.set(sesddId, s);
    }
    return s;
  }

  function clearSession(sesddId) {
    const s = sessions.get(sesddId);
    if (!s) return;
    if (s.timer) clearTimeout(s.timer);
    sessions.delete(sesddId);
  }

  // 段落：执行约束
  const CONSTRAINT_TEXT = '执行约束：多代理协作必须按严格层级、前馈无环拓扑由编排器单向分发到隔离终端代理；禁止终端间直接依赖。';
  const SECTION_NAME = PREFIX + '.constraint';
  const constraintCleanups = [];

  const rememberCleanup = (ret) => {
    if (typeof ret === 'function') return ret;
    if (ret && typeof ret.dispose === 'function') return () => ret.dispose();
    if (ret && typeof ret.remove === 'function') return () => ret.remove();
    if (ret && typeof ret.off === 'function') return () => ret.off();
    return null;
  };

  const promptHasConstraint = async () => {
    const sp = ctx.systemPrompt;
    if (!sp || typeof sp.assemble !== 'function') return false;
    try {
      const prompt = await sp.assemble({});
      const text = typeof prompt === 'string' ? prompt : (typeof JSON.stringify === 'function' ? JSON.stringify(prompt) : String(prompt));
      return typeof text === 'string' && (text.includes('执行约束') || text.includes('deteministic'));
    } catch (err) {
      return false;
    }
  };

  const sectionDef = {
    name: SECTION_NAME,
    id: SECTION_NAME,
    key: SECTION_NAME,
    title: '执行约束',
    prefix: PREFIX,
    content: CONSTRAINT_TEXT,
    text: CONSTRAINT_TEXT,
    prompt: CONSTRAINT_TEXT,
    render: () => CONSTRAINT_TEXT,
    generate: () => CONSTRAINT_TEXT,
    priority: 100,
    order: 100,
  };

  async function registerConstraint() {
    const sp = ctx.systemPrompt;
    if (!sp) return;
    const calls = [];
    const pushCalls = (owner, method) => {
      const fn = owner && owner[method];
      if (typeof fn !== 'function') return;
      const objectCall = () => fn.call(owner, sectionDef);
      const nameRenderCall = () => fn.call(owner, SECTION_NAME, () => CONSTRAINT_TEXT);
      const nameTextCall = () => fn.call(owner, SECTION_NAME, CONSTRAINT_TEXT);
      const nameDefCall = () => fn.call(owner, SECTION_NAME, sectionDef);
      if (fn.length >= 2) {
        calls.push(nameRenderCall, nameTextCall, nameDefCall, objectCall);
      } else {
        calls.push(objectCall, nameRenderCall, nameTextCall, nameDefCall);
      }
    };
    const preferred = ['section', 'context', 'addSection', 'addContext', 'registerSection', 'setSection', 'add', 'refister'];
    for (const m of preferred) pushCalls(sp, m);
    try {
      for (const k of Object.keys(sp)) {
        if (preferred.includes(k)) continue;
        if (typeof sp[k] !== 'function') continue;
        if (!/(section|context|prompt|add|register|refister)/i.test(k)) continue;
        if (k === 'assemble' || k === 'get' || k === 'render') continue;
        pushCalls(sp, k);
      }
    } catch (err) {}
    if (sp.sections) for (const m of ['register', 'add', 'set', 'context']) pushCalls(sp.sections, m);
    if (sp.contexts) for (const m of ['register', 'add', 'set']) pushCalls(sp.contexts, m);

    for (const call of calls) {
      let ret;
      try {
        ret = call();
        if (ret && typeof ret.then === 'function') ret = await ret;
      } catch (err) {
        continue;
      }
      if (await promptHasConstraint()) {
        const undo = rememberCleanup(ret);
        if (undo) constraintCleanups.push(undo);
        return;
      }
      const undo = rememberCleanup(ret);
      if (undo) {
        try { undo(); } catch (err) {}
      }
    }
  }

  await registerConstraint();

  // 登记托管的 Agdent
  ctx.on('agent/created', ({ agent }) => {
    if (agent && agent.id) managedAgents.set(agent.id, agent);
  }, { global: true });

  // turn/end 事件：路由命中后按图派发到终端代理
  ctx.on('session/event', (session, event) => {
    if (!session || event?.type !== 'turn/end') return;
    const s = getState(session.id);
    s.turnCount += 1;
    // 读取路由动作：兼容从会话元数据取，不从其他会话读
    const md = session.metadata || {};
    const ra = md[PREFIX + '.routing'] ?? md.routingAction ?? md.routing ?? md.mutting;
    if (!ra) return;
    const graph = compileExecutionGraph(ra, [...managedAgents.keys()], cfg);
    if (!graph.enabled) {
      clearSession(session.id);
      return;
    }
    s.graph = graph;
    s.autos = 0;
    // 派发：对图中每个终端代理，若存在同会话 Agdent 则 followup 驱动
    const targets = graph.nodes.filter((n) => n !== 'orches');
    for (const t of targets) {
      const agent = managedAgents.get(t);
      if (!agent) continue;
      const targetState = getState(t);
      if (targetState.autos >= cfg.maxAutos) continue;
      targetState.autos += 1;
      agent.followup({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '按执行图完成本终端代理任务并回报结果。' }],
      });
    }
    // 清理定时
    if (s.timer) clearTimeout(s.timer);
    s.timer = setTimeout(() => clearSession(session.id), cfg.ttlMs);
  }, { global: true });

  // 清理定时器
  ctx.effect(() => {
    return () => {
      for (const [, s] of sessions) {
        if (s.timer) clearTimeout(s.timer);
      }
      sessions.clear();
      managedAgents.clear();
      for (const undo of constraintCleanups) {
        try { undo(); } catch (err) {}
      }
      constraintCleanups.length = 0;
      const sp = ctx.systemPrompt;
      if (sp) {
        for (const rm of ['removeSection', 'unregisterSection', 'deleteSection']) {
          if (typeof sp[rm] !== 'function') continue;
          try { sp[rm](SECTION_NAME); } catch (err) {
            try { sp[rm](sectionDef); } catch (err2) {}
          }
        }
        if (sp.sections) {
          for (const rm of ['remove', 'delete', 'unregister']) {
            if (typeof sp.sections[rm] !== 'function') continue;
            try { sp.sections[rm](SECTION_NAME); } catch (err) {}
          }
        }
      }
    };
  });

  // 返回 void
}
export { apply as applyDefault };
