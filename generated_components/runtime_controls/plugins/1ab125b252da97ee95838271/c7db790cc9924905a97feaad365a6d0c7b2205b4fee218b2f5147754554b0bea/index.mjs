// LOCKED: false
const PLUGIN_PREFIX = 'evaluationFeedback';
export const name = 'evaluation-feedback';
export const inject = ['tools', 'systemPrompt'];

const TOOL_NAME = 'evaluationFeedbackSelect';
const DEFAULT_SESSION = 'default';

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function requireNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return v;
}

export function createEvaluationState() {
  return { bpop: [], sessions: {}, latestSessionId: null };
}

function normalizeCandidates(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new Error('candidates must be a non-empty array');
  }
  const seen = new Set();
  const nodes = [];
  for (let pos = 0; pos < candidates.length; pos = pos + 1) {
    const c = candidates[pos];
    if (!c || typeof c !== 'object') {
      throw new Error('each candidate must be an object');
    }
    const text = c.text;
    if (typeof text !== 'string') {
      throw new Error('candidate text must be a string');
    }
    const pointScore = c.pointScore;
    if (!isFiniteNumber(pointScore)) {
      throw new Error('candidate pointScore must be a finit number');
    }
    const index = c.index === undefined ? pos : c.index;
    if (!Number.isInteger(index) || index < 0) {
      throw new Error('candidate index must be a non-negative integer');
    }
    if (seen.has(index)) {
      throw new Error('candidate index must be unique');
    }
    seen.add(index);
    nodes.push({ index, text, pointScore });
  }
  return nodes;
}

function normalizePairwise(pairwise, indexSet) {
  if (pairwise === undefined || pairwise === null) return [];
  if (!Array.isArray(pairwise)) {
    throw new Error('pairwise must be an array');
  }
  const out = [];
  for (let pos = 0; pos < pairwise.length; pos = pos + 1) {
    const p = pairwise[pos];
    if (!p || typeof p !== 'object') {
      throw new Error('each pairwise entry must be an object');
    }
    const i = p.i;
    const j = p.j;
    const forward = p.forward;
    const reverse = p.reverse;
    if (!indexSet.has(i) || !indexSet.has(j)) {
      throw new Error('pairwise must reference existing candidate indexes');
    }
    if (i === j) {
      throw new Error('pairwise must compare two distinct candidates');
    }
    if (!indexSet.has(forward) || !indexSet.has(reverse)) {
      throw new Error('pairwise winner must be one of the two candidates');
    }
    if (forward !== i && forward !== j) {
      throw new Error('pairwise forward winner must be i or j');
    }
    if (reverse !== i && reverse !== j) {
      throw new Error('pairwise reverse winner must be i or j');
    }
    let strength;
    if (p.strength !== undefined) {
      if (!isFiniteNumber(p.strength) || p.strength < 0) {
        throw new Error('pairwise strength must be a non-negative finit number');
      }
      strength = p.strength;
    }
    out.push({ i, j, forward, reverse, strength, order: pos });
  }
  return out;
}

function computeDepth(nodes, edges) {
  const adjacency = new Map();
  for (const n of nodes) adjacency.set(n.index, []);
  for (const e of edges) {
    if (!adjacency.has(e.from)) adjacency.set(e.from, []);
    adjacency.get(e.from).push(e.to);
  }
  const memo = new Map();
  function dfs(v) {
    if (memo.has(v)) return memo.get(v);
    let best = 0;
    for (const w of adjacency.get(v) ?? []) {
      const d = dfs(w) + 1;
      if (d > best) best = d;
    }
    memo.set(v, best);
    return best;
  }
  for (const n of nodes) dfs(n.index);
  return memo;
}

function buildAcyclicGraph(nodes, pairs) {
  const nodeByIndex = new Map();
  for (const n of nodes) nodeByIndex.set(n.index, n);
  const edgeByKey = new Map();
  for (const p of pairs) {
    if (p.forward !== p.reverse) continue;
    const winner = p.forward;
    const loser = p.i === winner ? p.j : p.i;
    const key = `${winner}->${loser}`;
    if (edgeByKey.has(key)) continue;
    const scoreGap = Math.abs(nodeByIndex.get(winner).pointScore - nodeByIndex.get(loser).pointScore);
    edgeByKey.set(key, {
      from: winner,
      to: loser,
      strength: p.strength === undefined ? scoreGap : p.strength,
      order: p.order
    });
  }
  const orderedEdges = Array.from(edgeByKey.values()).sort((a, b) => {
    if (b.strength !== a.strength) return b.strength - a.strength;
    return a.order - b.order;
  });
  const adjacency = new Map();
  for (const n of nodes) adjacency.set(n.index, []);
  function canReach(from, target) {
    const stack = [from];
    const visited = new Set();
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur === target) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const next of adjacency.get(cur) ?? []) stack.push(next);
    }
    return false;
  }
  const kept = [];
  for (const e of orderedEdges) {
    if (e.from === e.to) continue;
    if (canReach(e.to, e.from)) continue;
    adjacency.get(e.from).push(e.to);
    kept.push(e);
  }
  return {
    nodes: nodes.map((n) => ({ index: n.index, pointScore: n.pointScore })),
    edges: kept.map((e) => ({ from: e.from, to: e.to, strength: e.strength }))
  };
}

function selectByDepth(nodes, depth) {
  let selected = null;
  for (const n of nodes) {
    const d = depth.get(n.index) ?? 0;
    if (selected === null) {
      selected = { index: n.index, text: n.text, pointScore: n.pointScore, depth: d };
      continue;
    }
    if (d > selected.depth) {
      selected = { index: n.index, text: n.text, pointScore: n.pointScore, depth: d };
    } else if (d === selected.depth && n.pointScore > selected.pointScore) {
      selected = { index: n.index, text: n.text, pointScore: n.pointScore, depth: d };
    } else if (d === selected.depth && n.pointScore === selected.pointScore && n.index < selected.index) {
      selected = { index: n.index, text: n.text, pointScore: n.pointScore, depth: d };
    }
  }
  return selected;
}

export function applyEvaluation(state, sessionId, input) {
  const safeState = state ?? createEvaluationState();
  const sid = sessionId || DEFAULT_SESSION;
  if (!input || typeof input !== 'object') {
    throw new Error('evaluation input must be an object');
  }
  const clientId = requireNonEmptyString(input.clientId, 'clientId');
  const modality = requireNonEmptyString(input.modality ?? input.modity, 'modality');
  const version = requireNonEmptyString(input.version, 'version');
  const candidateGroupId = requireNonEmptyString(input.candidateGroupId, 'candidateGroupId');
  const nodes = normalizeCandidates(input.candidates);
  const indexSet = new Set(nodes.map((n) => n.index));
  const pairs = normalizePairwise(input.pairwise, indexSet);
  const graph = buildAcyclicGraph(nodes, pairs);
  const depth = computeDepth(graph.nodes, graph.edges);
  const selected = selectByDepth(nodes, depth);
  if (!selected) throw new Error('no candidate could be selected');
  const bpopEntry = {
    clientId,
    modality,
    modity: modality,
    version,
    candidateGroupId,
    sessionId: sid,
    selectedIndex: selected.index,
    graph: { nodes: graph.nodes, edges: graph.edges }
  };
  const sessions = { ...safeState.sessions };
  sessions[sid] = {
    selectedIndex: selected.index,
    selectedText: selected.text,
    clientId,
    modality,
    version,
    candidateGroupId
  };
  const nextState = {
    bpop: [...safeState.bpop, bpopEntry],
    sessions,
    latestSessionId: sid
  };
  return {
    state: nextState,
    result: {
      selected: { index: selected.index, text: selected.text, pointScore: selected.pointScore, depth: selected.depth },
      graph,
      bpopEntry
    }
  };
}

export function buildPromptText(state, sessionId) {
  if (!state) return '';
  const sid = sessionId === undefined || sessionId === null ? state.latestSessionId : sessionId;
  if (sid === undefined || sid === null) return '';
  const s = state.sessions ? state.sessions[sid] : null;
  if (!s) return '';
  return `[${PLUGIN_PREFIX}] selected candidate #${s.selectedIndex}; client=${s.clientId}; modality=${s.modality}; version=${s.version}; candidateGroup=${s.candidateGroupId};\n${s.selectedText}`;
}

function sessionIdFromExec(exec) {
  const session = exec?.agent?.session;
  if (!session) return DEFAULT_SESSION;
  return session.id ?? session.sessionId ?? DEFAULT_SESSION;
}

function sessionIdFromEventSession(session) {
  if (!session) return DEFAULT_SESSION;
  return session.id ?? session.sessionId ?? DEFAULT_SESSION;
}

function sessionIdFromPromptArg(arg) {
  if (typeof arg === 'string') return arg;
  if (!arg || typeof arg !== 'object') return null;
  return arg.sessionId ?? arg.session?.id ?? arg.session?.sessionId ?? arg.agent?.session?.id ?? arg.agent?.session?.sessionId ?? null;
}

function registerPromptSection(ctx, render) {
  const service = ctx.systemPrompt;
  if (!service) return;
  const sectionId = `${PLUGIN_PREFIX}/selectedResponse`;
  const def = {
    id: sectionId,
    name: sectionId,
    title: `${PLUGIN_PREFIX} selected response`,
    order: 900,
    enabled: true,
    render: (arg) => render(arg),
    generate: (arg) => render(arg),
    get content() { return render(null); },
    get text() { return render(null); }
  };
  if (typeof service.section === 'function') {
    try {
      service.section(def);
      return;
    } catch (_err) {
      try {
        service.section(sectionId, render);
        return;
      } catch (_err2) {
        try { service.section(sectionId, { render }); return; } catch (_err3) {}
      }
    }
  }
  if (typeof service.context === 'function') {
    try {
      service.context(def);
      return;
    } catch (_err) {
      try {
        service.context(sectionId, render);
        return;
      } catch (_err2) {
        try { service.context(sectionId, { render }); return; } catch (_err3) {}
      }
    }
  }
}

export function apply(ctx, config = {}) {
  let state = createEvaluationState();
  const sourceToolName = config?.evaluationSourceTool ?? null;
  const callNames = new Map();

  function applyInput(args, sid) {
    const applied = applyEvaluation(state, sid, args);
    state = applied.state;
    return applied.result;
  }

  function executeSelect(args, exec) {
    let parsed = args;
    if (typeof parsed === 'string') {
      parsed = JSON.parse(parsed);
    }
    const sid = sessionIdFromExec(exec);
    return applyInput(parsed, sid);
  }

  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Apply internal candidate evaluation: build an acyclic SOCA preference graph, select the delivered response by graph depth (ties: higher pointwise score, then smaller candidate index), and record the local graph in Bpop.',
    parameters: {
      type: 'object',
      properties: {
        clientId: { type: 'string' },
        modality: { type: 'string' },
        version: { type: 'string' },
        candidateGroupId: { type: 'string' },
        candidates: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              index: { type: 'integer' },
              text: { type: 'string' },
              pointScore: { type: 'number' }
            },
            required: ['text', 'pointScore']
          }
        },
        pairwise: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              i: { type: 'integer' },
              j: { type: 'integer' },
              forward: { type: 'integer' },
              reverse: { type: 'integer' },
              strength: { type: 'number' }
            },
            required: ['i', 'j', 'forward', 'reverse']
          }
        }
      },
      required: ['clientId', 'modality', 'version', 'candidateGroupId', 'candidates']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => executeSelect(args, exec)
  });

  registerPromptSection(ctx, (arg) => {
    const sid = sessionIdFromPromptArg(arg);
    return buildPromptText(state, sid);
  });

  ctx.on('session/event', (session, event) => {
    const type = event?.type;
    const data = event?.data;
    if (type === 'tool/call') {
      const callId = data?.callId;
      const toolName = data?.toolName ?? data?.name;
      if (callId && toolName) callNames.set(callId, toolName);
      return;
    }
    if (type === 'tool/result') {
      const message = data?.message;
      const callId = message?.toolCallId;
      const toolName = callId ? callNames.get(callId) : null;
      if (!callId) return;
      callNames.delete(callId);
      if (!toolName || sourceToolName === null || toolName !== sourceToolName) return;
      if (message?.isError === true) return;
      try {
        const content = typeof message.content === 'string' ? JSON.parse(message.content) : message.content;
        if (content && typeof content === 'object') {
          applyInput(content, sessionIdFromEventSession(session));
        }
      } catch (_err) {
        // 外部评价工具返回格式不合法时不改变学习状态。
      }
      return;
    }
    if (type === 'session/end') {
      const sid = sessionIdFromEventSession(session);
      if (state.sessions[sid]) {
        const sessions = { ...state.sessions };
        delete sessions[sid];
        const latest = state.latestSessionId === sid ? null : state.latestSessionId;
        state = { bpop: state.bpop, sessions, latestSessionId: latest };
      }
    }
  });
}
