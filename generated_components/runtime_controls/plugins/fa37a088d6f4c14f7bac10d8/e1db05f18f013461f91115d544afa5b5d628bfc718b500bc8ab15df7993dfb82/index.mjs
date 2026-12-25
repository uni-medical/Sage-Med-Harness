// LOCKED: false
export const name = 'topology-visibility-context';
export const inject = ['systemPrompt', 'tools'];
export const toolName = 'topoVisConfigure';

const TOPOLOGY_VALUES = ['SharedPool', 'Decentralized', 'Layers', 'Centralized'];
const SECTION_NAME = 'topoVis-peer-context';
const RUNS = new Map();

function emptyView() {
  return { active: false, round: null, sourceRound: null, topology: null, peers: [], text: '' };
}

export function selectSourceRound(round) {
  if (round === 'r1') return 'r0';
  if (round === 'r2') return 'r1';
  return null;
}

export function allowedPeerIds(topology, agentId, agents) {
  if (!Array.isArray(agents) || agents.length === 0 || typeof agentId !== 'string' || agentId.length === 0) return [];
  if (agents.some(a => typeof a !== 'string' || a.length === 0)) return [];
  if (new Set(agents).size !== agents.length) return [];
  if (!agents.includes(agentId)) return [];
  const n = agents.length;
  const i = agents.indexOf(agentId);
  if (topology === 'SharedPool') return agents.filter(a => a !== agentId);
  if (topology === 'Decentralized') {
    const seen = new Set();
    if (n >= 2) {
      seen.add(agents[(i - 1 + n) % n]);
      seen.add(agents[(i + 1) % n]);
    }
    seen.delete(agentId);
    return Array.from(seen);
  }
  if (topology === 'Layers') return i > 0 ? [agents[i - 1]] : [];
  if (topology === 'Centralized') {
    const hub = agents[0];
    if (agentId === hub) return agents.slice(1);
    return i > 0 ? [hub] : [];
  }
  return [];
}

export function buildPeerView(state, agentId) {
  const empty = emptyView();
  if (!state || typeof state !== 'object' || typeof agentId !== 'string' || agentId.length === 0) return empty;
  const sourceRound = selectSourceRound(state.round);
  if (!sourceRound || !TOPOLOGY_VALUES.includes(state.topology)) return empty;
  if (!Array.isArray(state.agents) || !state.agents.includes(agentId)) return empty;
  const ids = allowedPeerIds(state.topology, agentId, state.agents);
  const bucket = state.prior && typeof state.prior === 'object' && !Array.isArray(state.prior) ? state.prior[sourceRound] : null;
  const peers = [];
  if (bucket && typeof bucket === 'object' && !Array.isArray(bucket)) {
    for (const pid of ids) {
      const text = bucket[pid];
      if (typeof text === 'string' && text.trim().length > 0) peers.push({ agentId: pid, text });
    }
  }
  const header = `[topoVis-peer-context] round=${state.round} topology=${state.topology} agent=${agentId} source=${sourceRound}`;
  const body = peers.map(p => `${p.agentId}: ${p.text}`).join('\n');
  return { active: true, round: state.round, sourceRound, topology: state.topology, peers, text: peers.length > 0 ? `${header}\n${body}` : '' };
}

function ensureRun(sessionId) {
  let state = RUNS.get(sessionId);
  if (!state) {
    state = { caseId: null, round: null, topology: null, agents: [], focusAgentId: null, prior: {} };
    RUNS.set(sessionId, state);
  }
  return state;
}

function toolSessionId(args, exec) {
  const fromExec = exec?.agent?.session?.id;
  if (typeof fromExec === 'string' && fromExec.length > 0) return fromExec;
  if (typeof args?.sessionId === 'string' && args.sessionId.length > 0) return args.sessionId;
  return 'default';
}

function contextSessionId(assembleCtx) {
  const candidates = [
    typeof assembleCtx?.session === 'string' ? assembleCtx.session : null,
    assembleCtx?.session?.id,
    assembleCtx?.sessionId,
    assembleCtx?.agent?.session?.id,
    assembleCtx?.meta?.sessionId
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.length > 0) return c;
  }
  return 'default';
}

function contextAgentId(assembleCtx, state) {
  const candidates = [
    typeof assembleCtx?.agent === 'string' ? assembleCtx.agent : null,
    assembleCtx?.agent?.id,
    assembleCtx?.agentId,
    assembleCtx?.meta?.agentId
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.length > 0) return c;
  }
  return typeof state.focusAgentId === 'string' && state.focusAgentId.length > 0 ? state.focusAgentId : null;
}

export function apply(ctx, _config = {}) {
  ctx.effect(() => () => {
    RUNS.clear();
  });

  ctx.tools.register({
    name: toolName,
    description: '配置上下文可见性过滤：设置当前会话案例、活跃轮次、可见性拓扑、有序代理列表、焦点代理及按轮次保存的同伴输出。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        caseId: { type: 'string' },
        agentId: { type: 'string' },
        topology: { type: 'string', enum: TOPOLOGY_VALUES },
        agents: { type: 'array', items: { type: 'string' } },
        round: { type: 'string', enum: ['r0', 'r1', 'r2', 'agg'] },
        priorRound: { type: 'string', enum: ['r0', 'r1', 'r2'] },
        priorEntries: {
          type: 'array',
          items: {
            type: 'object',
            properties: { agentId: { type: 'string' }, text: { type: 'string' } },
            required: ['agentId', 'text']
          }
        },
        reset: { type: 'boolean' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const input = args ?? {};
      const sessionId = toolSessionId(input, exec);
      if (input.reset === true) {
        RUNS.delete(sessionId);
        return { ok: true, sessionId, reset: true };
      }
      if (input.agents !== undefined) {
        if (!Array.isArray(input.agents) || input.agents.some(a => typeof a !== 'string' || a.trim().length === 0) || new Set(input.agents).size !== input.agents.length) {
          return { ok: false, reason: 'agents 必须为互不相同的非空字符串数组' };
        }
      }
      if (input.priorEntries !== undefined) {
        if (!Array.isArray(input.priorEntries) || input.priorEntries.some(e => !e || typeof e !== 'object' || typeof e.agentId !== 'string' || typeof e.text !== 'string')) {
          return { ok: false, reason: 'priorEntries 必须为 {agentId,text} 数组' };
        }
      }
      const state = ensureRun(sessionId);
      if (typeof input.caseId === 'string') state.caseId = input.caseId;
      if (TOPOLOGY_VALUES.includes(input.topology)) state.topology = input.topology;
      if (Array.isArray(input.agents)) state.agents = input.agents.slice();
      if (typeof input.round === 'string') state.round = input.round;
      if (typeof input.agentId === 'string') state.focusAgentId = input.agentId;
      if (Array.isArray(input.priorEntries)) {
        const r = typeof input.priorRound === 'string' ? input.priorRound : (state.round ?? 'r0');
        const bucket = state.prior[r] ?? {};
        for (const entry of input.priorEntries) {
          if (entry.agentId.length > 0) bucket[entry.agentId] = entry.text;
        }
        state.prior[r] = bucket;
      }
      return { ok: true, sessionId, caseId: state.caseId, topology: state.topology, round: state.round, agents: state.agents.slice(), focusAgentId: state.focusAgentId, roundsWithPrior: Object.keys(state.prior) };
    }
  });

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 73,
    text: (assembleCtx) => {
      const sessionId = contextSessionId(assembleCtx);
      const state = RUNS.get(sessionId);
      if (!state) return '';
      const agentId = contextAgentId(assembleCtx, state);
      if (!agentId) return '';
      return buildPeerView(state, agentId).text;
    }
  });
}
