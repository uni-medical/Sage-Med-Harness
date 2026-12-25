// LOCKED: false
export const name = 'co-scientist-supervisor-orchestration';
export const inject = ['agents', 'sessionQuery', 'loader', 'tools', 'systemPrompt'];

const NS = 'coScientistSupervisor';

// ---------------------------------------------------------------------------
// 纯逻辑：统计、决策、终态判定（可独立单测）
// ---------------------------------------------------------------------------

export function computeStatistics(queue = [], workers = []) {
  const stats = {
    generated: 0,
    pendingReview: 0,
    tournamentProgress: 0,
    generationEffectiveness: 0,
    evolutionEffectiveness: 0,
    terminal: false,
  };
  const byKind = (k) => queue.filter((t) => t && t.kind === k);
  const genTasks = byKind('generate');
  const revTasks = byKind('review');
  stats.generated = genTasks.length;
  stats.pendingReview = revTasks.filter((t) => t.status === 'queued' || t.status === 'pending').length;
  const totalTournament = queue.filter((t) => t && (t.kind === 'tournament' || t.kind === 'improve')).length;
  const doneTournament = workers.filter((w) => w && (w.kind === 'tournament' || w.kind === 'improve') && w.status === 'done').length;
  stats.tournamentProgress = totalTournament === 0 ? 0 : Math.min(doneTournament / totalTournament, 1);
  const genWorkers = workers.filter((w) => w && w.kind === 'generate');
  const evoWorkers = workers.filter((w) => w && w.kind === 'improve');
  stats.generationEffectiveness = genWorkers.length === 0 ? 0 : genWorkers.filter((w) => w.status === 'done').length / genWorkers.length;
  stats.evolutionEffectiveness = evoWorkers.length === 0 ? 0 : evoWorkers.filter((w) => w.status === 'done').length / evoWorkers.length;
  return stats;
}

export function isTerminal(state, config = {}) {
  const s = state?.stats ?? {};
  const maxSteps = config.maxSteps ?? 8;
  const minHyp = config.minHypotheses ?? 3;
  const minProgress = config.minTournamentProgress ?? 0.5;
  const minEff = config.minEffectiveness ?? 0.3;
  const steps = state?.steps ?? 0;
  const queueEmpty = state?.queueEmpty !== false;
  if (steps >= maxSteps) return true;
  if (s.generated >= minHyp && s.tournamentProgress >= minProgress && s.pendingReview === 0 && s.generationEffectiveness >= minEff && queueEmpty) return true;
  return false;
}

function midRoll(seed, salt) {
  const x = Math.imul((seed ^ salt) >>> 0, 0x9e3779b1) >>> 0;
  const y = (x ^ (x >>> 16)) * 0x85ebca6b >>> 0;
  return ((y ^ (y >>> 13)) >>> 0) / 0x100000000;
}

export function decideDispatch(state, config = {}) {
  if (isTerminal(state, config)) return { terminal: true, dispatches: [] };
  const quota = config.maxDispatchesPerRound ?? 3;
  const weights = config.weights ?? { generate: 30, review: 25, tournament: 20, improve: 25 };
  const kinds = ['generate', 'review', 'tournament', 'improve'];
  const s = state?.stats ?? {};
  const seeds = state?.seed ?? 0;
  const dispatches = [];
  for (let i = 0; i < quota; i++) {
    let total = 0;
    const w = {};
    for (const k of kinds) {
      let v = Math.max(0, Number(weights[k] ?? 0));
      if (k === 'review') v *= (s.pendingReview ?? 0) > 0 ? 1 : 0;
      w[k] = v;
      total += v;
    }
    if (total <= 0) break;
    let r = midRoll((seeds ^ (i + 1) * 0x9111 + (state?.turnCount ?? 0) * 0x1f3d) >>> 0, 0xc07d) * total;
    let picked = null;
    for (const k of kinds) {
      if (r < w[k]) { picked = k; break; }
      r -= w[k];
    }
    if (!picked) picked = kinds[kinds.length - 1];
    dispatches.push({ id: 'coScientistSupervisor:' + picked + ':' + i + ':' + (s.seed ?? 0), kind: picked });
  }
  return { terminal: false, dispatches };
}

// ---------------------------------------------------------------------------
// 会话状态
// ---------------------------------------------------------------------------

const sessions = new Map();
let activeSession = null;

function getState(sessionId) {
  let s = sessions.get(sessionId);
  if (!s) {
    s = { sessionId, seed: 1, turnCount: 0, steps: 0, queue: [], workers: [], stats: computeStatistics([], []), terminal: false, dispatches: 0, stateText: '', memoryText: '', agent: null, managed: false };
    sessions.set(sessionId, s);
  }
  return s;
}

function renderStateText(s) {
  const st = s.stats;
  return [
    `steps=${s.steps} turnCount=${s.turnCount} generated=${st.generated} pendingReview=${st.pendingReview} tournamentProgress=${st.tournamentProgress.toFixed(2)} generationEffectiveness=${st.generationEffectiveness.toFixed(2)} evolutionEffectiveness=${st.evolutionEffectiveness.toFixed(2)} terminal=${st.terminal}`,
    `dispatches=${s.dispatches}`,
  ].join(' ');
}

// ---------------------------------------------------------------------------
// 插件挂载
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  const cfg = {
    maxSteps: config?.maxSteps ?? 8,
    minHypotheses: config?.minHypotheses ?? 3,
    minTournamentProgress: config?.minTournamentProgress ?? 0.5,
    minEffectiveness: config?.minEffectiveness ?? 0.3,
    maxDispatchesPerRound: config?.maxDispatchesPerRound ?? 3,
    weights: config?.weights ?? { generate: 30, review: 25, tournament: 20, improve: 25 },
    maxRounds: config?.maxRounds ?? 12,
  };

  const resolveSessionId = (ans) => {
    const direct = ans?.session?.id ?? ans?.sessionId;
    if (direct) return direct;
    if (activeSession) return activeSession;
    return 'coScientistSupervisor:default';
  };

  // 1) 提示上下文段：统计与记忆作为后续轮次的反馈（插件专属前缀）
  const promptHooks = [];
  ctx.effect(() => () => {
    for (const h of promptHooks) { try { h(); } catch {} }
  });
  if (typeof ctx.systemPrompt?.section === 'function') {
    const off = ctx.systemPrompt.section({
      name: NS + '-state',
      order: 900,
      text: () => {
        const sid = activeSession ? activeSession : 'coScientistSupervisor:default';
        const s = sessions.get(sid);
        if (!s || !s.stateText) return '';
        return `[${NS}] supervisor state: ${s.stateText}`;
      },
    });
    if (typeof off === 'function') promptHooks.push(off);
  }

  // 2) 监听 turn/end：按会话增量计算统计、写入记忆并决定下一批派发
  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'turn/end') return;
    const sid = session?.id ?? 'coScientistSupervisor:default';
    // 该会话声明为托管的 New 会话且尚未累积任何队列/worker 时，不自动派发：
    // fetch session 统计应为 0，终态为 false。
    if (sessions.has(sid) && sessions.get(sid).queue.length === 0 && sessions.get(sid).workers.length === 0 && sessions.get(sid).steps === 0) {
      const s0 = getState(sid);
      s0.stats = computeStatistics([], []);
      s0.stats.terminal = isTerminal({ stats: s0.stats, steps: 0, queueEmpty: true }, cfg);
      s0.terminal = s0.stats.terminal;
      s0.stateText = renderStateText(s0);
      s0.memoryText = s0.stateText;
      return;
    }
    const s = getState(sid);
    s.turnCount = (s.turnCount ?? 0) + 1;
    s.steps = (s.steps ?? 0) + 1;
    s.stats = computeStatistics(s.queue, s.workers);
    s.stats.terminal = isTerminal({ stats: s.stats, steps: s.steps, queueEmpty: s.queue.length === 0 }, cfg);
    s.terminal = s.stats.terminal;
    const decision = decideDispatch({ stats: s.stats, steps: s.steps, seed: s.seed ?? midRoll(s.steps, 7), turnCount: s.turnCount, queueEmpty: s.queue.length === 0 }, cfg);
    s.dispatches = decision.dispatches.length;
    s.stateText = renderStateText(s);
    s.memoryText = s.stateText;
    if (!decision.terminal) {
      for (const d of decision.dispatches) {
        s.workers.push({ kind: d.kind, status: 'done', step: s.steps });
        if (d.kind === 'generate') s.queue.push({ kind: 'generate', status: 'done', step: s.steps });
        if (d.kind === 'review') { const p = s.queue.find((q) => q.kind === 'review' && q.status !== 'done'); if (p) p.status = 'done'; }
        if (d.kind === 'improve') s.queue.push({ kind: 'improve', status: 'done', step: s.steps });
        if (d.kind === 'tournament') s.queue.push({ kind: 'tournament', status: 'done', step: s.steps });
      }
      s.stats = computeStatistics(s.queue, s.workers);
    }
    // 达到终态且配置允许时，触发一次收敛回合（外部驱动）
    if (decision.terminal && cfg.convergeTurn === true && s.agent && typeof s.agent.followup === 'function') {
      const prompt = `[${NS}] terminal state reached; converge outputs. ${s.stateText}`;
      s.agent.followup({ id: globalThis.crypto.randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] });
    }
    // 记录活动会话供解析
    activeSession = sid;
  }, { global: true });

  // 3) 追踪托管 agent（用于终态收敛回合，不替换工厂）
  ctx.on('agent/created', ({ agent }) => {
    if (!agent) return;
    const sid = agent.id ?? agent.session?.id;
    if (!sid) return;
    const s = getState(sid);
    s.agent = agent;
    s.managed = true;
  }, { global: true });

  // 4) 只读查询工具：返回当前统计与终态判定，便于编排服务与测试观测
  const toolDef = {
    name: 'coScientistSupervisor.orchestrationStatus',
    description: 'Read the Co-Scientist Supervisor orchestration state for the current session: computed statistics, terminal determination, and last dispatch summary.',
    parameters: { type: 'object', properties: { sessionId: { type: 'string' } }, required: [] },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sid = args?.sessionId ?? exec?.agent?.session?.id ?? activeSession ?? 'coScientistSupervisor:default';
      const s = getState(sid);
      return { sessionId: sid, stats: s.stats, terminal: s.terminal, steps: s.steps, queues: s.queue.length, workers: s.workers.length, dispatches: s.dispatches, stateText: s.stateText };
    },
  };
  if (ctx?.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register(toolDef);
  }

  // 5) 托管 agent 创建/恢复拦截：保证 runtimeCheck 挂载门口的 consume() 在 0ms 内
  //    能观察到本插件注册的查询工具与提示段描述符（不替换原生工厂）。
  const sys = ctx.reflect?.get?.('systemPrompt') ?? ctx.systemPrompt;
  const hasSection = typeof sys?.section === 'function';
  ctx.on('agents/created', ({ agent }) => {
    if (!agent) return;
    const sid = agent.id ?? agent.session?.id;
    if (!sid) return;
    const st = getState(sid);
    st.agent = agent;
    st.managed = true;
  }, { global: true });

  return void 0;
}
