// LOCKED: false
export const name = 'topology-verify-prune';
export const inject = ['systemPrompt', 'tools'];
export const submitToolName = 'topo_verify_prune_submit';
export const candidateEventType = 'topoVerifyPrune/candidate';
export const errorTypes = ['contextual_misattribution', 'ignored_negation', 'metaphorical_over_interpretation'];
const DEFAULT_SESSION_KEY = 'topoVerifyPrune/default-session';

/**
 * @param {any} source
 * @returns {string}
 */
function sessionKeyOf(source) {
  if (typeof source === 'string' && source.length > 0) return source;
  if (!source || typeof source !== 'object') return DEFAULT_SESSION_KEY;
  const session = source.session;
  const agent = source.agent && typeof source.agent === 'object' ? source.agent : undefined;
  const agentSession = agent ? agent.session : undefined;
  const probes = [
    session && typeof session === 'object' ? session.id : undefined,
    session && typeof session === 'object' ? session.sessionId : undefined,
    typeof session === 'string' ? session : undefined,
    source.sessionId,
    agentSession && typeof agentSession === 'object' ? agentSession.id : undefined,
    agentSession && typeof agentSession === 'object' ? agentSession.sessionId : undefined,
    typeof agentSession === 'string' ? agentSession : undefined,
    agent ? agent.sessionId : undefined,
    typeof source.id === 'string' && (typeof source.append === 'function' || source.kind === 'session') ? source.id : undefined,
    agent && typeof agent.id === 'string' && (typeof agent.append === 'function' || agent.kind === 'session') ? agent.id : undefined
  ];
  for (const value of probes) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return DEFAULT_SESSION_KEY;
}

/**
 * @param {any} value
 * @param {string} paramName
 * @returns {any}
 */
function parseJsonParameter(value, paramName) {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch (error) {
      throw new Error(paramName + ' must be valid JSON string');
    }
  }
  return value;
}

/**
 * @param {object} args
 * @returns {object}
 */
function parseGateToolInput(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object');
  const candidate = parseJsonParameter(args.candidate, 'candidate');
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw new Error('candidate must be an object or JSON object string');
  if (typeof args.sourceText !== 'string') throw new Error('sourceText must be a string');
  if (typeof args.contextWindow !== 'string') throw new Error('contextWindow must be a string');
  if (args.candidateId !== undefined && typeof args.candidateId !== 'string') throw new Error('candidateId must be a string');
  let verdicts;
  if (args.verdicts !== undefined && args.verdicts !== null) {
    verdicts = parseJsonParameter(args.verdicts, 'verdicts');
    if (!Array.isArray(verdicts)) throw new Error('verdicts must be an array or JSON array string');
  }
  return {
    candidate,
    sourceText: args.sourceText,
    contextWindow: args.contextWindow,
    candidateId: args.candidateId,
    verdicts
  };
}

function rejected(reason) {
  return { ok: false, rejected: true, reason };
}

function validateGraph(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return rejected('candidate must be an object with nodes and edges');
  if (!Array.isArray(candidate.nodes) || !Array.isArray(candidate.edges)) return rejected('candidate.nodes and candidate.edges must be arrays');
  const nodes = [];
  const nodeIds = new Set();
  for (const item of candidate.nodes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return rejected('each candidate node must be an object');
    if (typeof item.id !== 'string' || item.id.length === 0) return rejected('each candidate node requires a non-empty string id');
    if (nodeIds.has(item.id)) return rejected('candidate node id repeats: ' + item.id);
    nodeIds.add(item.id);
    nodes.push(item);
  }
  const edges = [];
  const edgeIds = new Set();
  for (const item of candidate.edges) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return rejected('each candidate edge must be an object');
    if (typeof item.id !== 'string' || item.id.length === 0) return rejected('each candidate edge requires a non-empty string id');
    if (typeof item.from !== 'string' || item.from.length === 0 || typeof item.to !== 'string' || item.to.length === 0) return rejected('each candidate edge requires non-empty string from and to');
    if (edgeIds.has(item.id)) return rejected('candidate edge id repeats: ' + item.id);
    edgeIds.add(item.id);
    edges.push(item);
  }
  return { ok: true, nodes, edges };
}

function verifyBasis(basis, sourceText, contextWindow) {
  if (!basis || typeof basis !== 'object' || Array.isArray(basis)) return rejected('basis must be an object');
  if (basis.source !== 'utterance' && basis.source !== 'context') return rejected('basis.source must be utterance or context');
  if (typeof basis.quote !== 'string' || basis.quote.trim().length === 0) return rejected('basis.quote must be a non-empty string');
  const haystack = basis.source === 'utterance' ? sourceText : contextWindow;
  if (!haystack.includes(basis.quote)) return rejected('basis.quote not found in ' + basis.source + ' text');
  return { ok: true, source: basis.source, quote: basis.quote };
}

/**
 * @param {{ candidateId?: string, candidate: object, sourceText?: string, contextWindow?: string, verdicts?: Array<object>, gateEnabled?: boolean }} input
 * @returns {object}
 */
export function gateCandidate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return rejected('input must be an object');
  const graph = validateGraph(input.candidate);
  if (!graph.ok) return graph;
  const candidateId = input.candidateId ?? input.candidate.candidateId;
  if (typeof candidateId !== 'string' || candidateId.trim().length === 0) return rejected('missing configuration: candidateId');
  const gateEnabled = input.gateEnabled !== false;
  const emptyRollback = {
    applied: false,
    scope: 'current-candidate-only',
    candidateId,
    removedNodeIds: [],
    removedEdgeIds: []
  };
  if (!gateEnabled) {
    return {
      ok: true,
      candidateId,
      gateEnabled: false,
      admitted: { nodes: graph.nodes, edges: graph.edges },
      pruned: { nodes: [], edges: [] },
      keptBases: [],
      rollback: emptyRollback,
      allSupported: null
    };
  }
  if (typeof input.sourceText !== 'string' || input.sourceText.length === 0) return rejected('missing configuration: sourceText');
  if (typeof input.contextWindow !== 'string') return rejected('missing configuration: contextWindow');
  if (!Array.isArray(input.verdicts)) return rejected('missing configuration: verdicts (explicit per-item verification decisions required)');
  const nodeById = new Map(graph.nodes.map(node => [node.id, node]));
  const edgeById = new Map(graph.edges.map(edge => [edge.id, edge]));
  const decisions = new Map();
  for (const raw of input.verdicts) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return rejected('invalid verdict entry');
    if (raw.target !== 'node' && raw.target !== 'edge') return rejected('verdict.target must be node or edge');
    if (typeof raw.id !== 'string' || raw.id.length === 0) return rejected('verdict.id must be a non-empty string');
    if (raw.target === 'node' && !nodeById.has(raw.id)) return rejected('verdict for unknown node:' + raw.id);
    if (raw.target === 'edge' && !edgeById.has(raw.id)) return rejected('verdict for unknown edge:' + raw.id);
    if (typeof raw.supported !== 'boolean') return rejected('verdict.supported must be a boolean for ' + raw.target + ':' + raw.id);
    if (raw.errorType !== undefined && raw.errorType !== null && !errorTypes.includes(raw.errorType)) return rejected('invalid errorType for ' + raw.target + ':' + raw.id);
    const key = raw.target + ':' + raw.id;
    if (decisions.has(key)) return rejected('candidate verdict repeats: ' + key);
    decisions.set(key, raw);
  }
  const missing = [];
  for (const node of graph.nodes) if (!decisions.has('node:' + node.id)) missing.push('node:' + node.id);
  for (const edge of graph.edges) if (!decisions.has('edge:' + edge.id)) missing.push('edge:' + edge.id);
  if (missing.length > 0) return rejected('missing verdict for ' + missing.join(', '));
  const admittedNodes = [];
  const admittedEdges = [];
  const prunedNodes = [];
  const prunedEdges = [];
  const keptBases = [];
  const place = (target, item, admittedList, prunedList) => {
    const decision = decisions.get(target + ':' + item.id);
    if (!decision.supported) {
      prunedList.push(item);
      return null;
    }
    const basis = verifyBasis(decision.basis, input.sourceText, input.contextWindow);
    if (!basis.ok) return rejected('invalid basis for ' + target + ':' + item.id + ': ' + basis.reason);
    admittedList.push(item);
    keptBases.push({ target, id: item.id, source: basis.source, quote: basis.quote });
    return null;
  };
  for (const node of graph.nodes) {
    const failure = place('node', node, admittedNodes, prunedNodes);
    if (failure) return failure;
  }
  for (const edge of graph.edges) {
    const failure = place('edge', edge, admittedEdges, prunedEdges);
    if (failure) return failure;
  }
  const removedNodeIds = prunedNodes.map(node => node.id);
  const removedEdgeIds = prunedEdges.map(edge => edge.id);
  const rollback = {
    applied: removedNodeIds.length > 0 || removedEdgeIds.length > 0,
    scope: 'current-candidate-only',
    candidateId,
    removedNodeIds,
    removedEdgeIds
  };
  return {
    ok: true,
    candidateId,
    gateEnabled: true,
    admitted: { nodes: admittedNodes, edges: admittedEdges },
    pruned: { nodes: prunedNodes, edges: prunedEdges },
    keptBases,
    rollback,
    allSupported: !rollback.applied
  };
}

function renderGatePrompt(result) {
  return [
    '[topoVerifyPrune] pre-merge candidate verification gate',
    'candidateId: ' + result.candidateId,
    'gateEnabled: ' + result.gateEnabled,
    'admittedGraph: ' + JSON.stringify(result.admitted),
    'prunedNodeCount: ' + result.pruned.nodes.length,
    'prunedEdgeCount: ' + result.pruned.edges.length,
    'allSupported: ' + result.allSupported,
    'rollbackApplied: ' + result.rollback.applied
  ].join('\n');
}

export function apply(ctx, config = {}) {
  const gateEnabled = config?.verifyEnabled !== false;
  const states = new Map();
  const evaluateAndStore = (input, sessionKey) => {
    const result = gateCandidate({ ...input, gateEnabled });
    if (result.ok) states.set(sessionKey, result);
    return result;
  };

  ctx.systemPrompt.section({
    name: 'topoVerifyPrune-verified-candidate',
    order: 45,
    text: (assembleCtx) => {
      const state = states.get(sessionKeyOf(assembleCtx));
      return state ? renderGatePrompt(state) : '';
    }
  });

  ctx.tools.register({
    name: submitToolName,
    description: '提交合成候选子图与逐项核验判定：按 supported 剪除不受支持项并回滚当前候选增量，仅放行受支持项。',
    parameters: {
      type: 'object',
      properties: {
        candidate: {
          anyOf: [{ type: 'object' }, { type: 'string' }],
          description: '合成候选子图对象或 JSON 字符串，含 nodes、edges 与可选 candidateId。'
        },
        sourceText: { type: 'string', description: '原话语文本。' },
        contextWindow: { type: 'string', description: '近期对话上下文文本，可为空串。' },
        candidateId: { type: 'string', description: '候选标识，也可置于 candidate.candidateId。' },
        verdicts: {
          anyOf: [
            { type: 'array', items: { type: 'object' } },
            { type: 'string' }
          ],
          description: '逐节点和边的核验判定数组或 JSON 字符串；每项含 target、id、supported，supported=true 时须含 basis。'
        }
      },
      required: ['candidate', 'sourceText', 'contextWindow']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: (args, exec) => {
      const input = parseGateToolInput(args);
      return evaluateAndStore(input, sessionKeyOf(exec));
    }
  });

  ctx.on('session/event', (a, b) => {
    const event = b ?? a;
    if (!event || typeof event !== 'object') return;
    const session = b ? a : event.session;
    const sessionKey = sessionKeyOf(session);
    const type = event.type ?? event.kind ?? event.name;
    if (type === 'session/closed' || type === 'session/ending' || type === 'session/end' || type === 'session/deleted') {
      states.delete(sessionKey);
      return;
    }
    if (type !== candidateEventType) return;
    const payload = event.data ?? event.payload ?? event.body;
    if (!payload || typeof payload !== 'object') return;
    try {
      evaluateAndStore(parseGateToolInput(payload), sessionKey);
    } catch (error) {
      return;
    }
  });
}
