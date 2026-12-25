// LOCKED: false
const DEFAULT_SESSION = '__default__';

function isNum(value) {
  return typeof value === 'number' && value === value && value - value === 0;
}

function isVector(value) {
  return Array.isArray(value) && value.length > 0 && value.every((item) => isNum(item));
}

function asSid(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function sessionIdOfExec(exec) {
  return asSid(exec?.agent?.session?.id) ?? asSid(exec?.agent?.sessionId) ?? DEFAULT_SESSION;
}

function sessionIdOfAssemble(assembleCtx) {
  return asSid(assembleCtx?.agent?.session?.id) ?? asSid(assembleCtx?.session?.id) ?? asSid(assembleCtx?.sessionId) ?? asSid(assembleCtx?.agent?.sessionId) ?? DEFAULT_SESSION;
}

function queryOfAssemble(assembleCtx) {
  const value = assembleCtx?.query ?? assembleCtx?.userQuery;
  return typeof value === 'string' ? value : null;
}

function graphOfAssemble(assembleCtx) {
  return assembleCtx?.graph ?? assembleCtx?.resourceGraph ?? assembleCtx?.episodeGraph ?? null;
}

export function vectorSim(a, b) {
  if (!isVector(a) || !isVector(b)) throw new TypeError('vectors must be non-empty arrays of finite numbers');
  if (a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  const value = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  if (value > 1) return 1;
  if (value < -1) return -1;
  return value;
}

function wordsOf(text) {
  const matched = String(text ?? '').toLowerCase().match(/[a-z0-9]+/g);
  return matched === null ? [] : matched;
}

function termMap(text) {
  const map = new Map();
  for (const word of wordsOf(text)) map.set(word, (map.get(word) ?? 0) + 1);
  return map;
}

export function lexSim(a, b) {
  const left = termMap(a);
  const right = termMap(b);
  if (left.size === 0 || right.size === 0) return 0;
  let dot = 0;
  for (const [word, count] of left) {
    const other = right.get(word);
    if (other !== undefined) dot += count * other;
  }
  let normA = 0;
  for (const count of left.values()) normA += count * count;
  let normB = 0;
  for (const count of right.values()) normB += count * count;
  if (normA === 0 || normB === 0) return 0;
  const value = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  if (value > 1) return 1;
  if (value < 0) return 0;
  return value;
}

function cmpNode(a, b) {
  if (a.episodeIndex !== b.episodeIndex) return a.episodeIndex - b.episodeIndex;
  if (a.order !== b.order) return a.order - b.order;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function textOf(value) {
  const parts = [];
  const walk = (item) => {
    if (item === null || item === undefined) return;
    if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
      parts.push(String(item));
      return;
    }
    if (Array.isArray(item)) {
      for (const child of item) walk(child);
      return;
    }
    if (typeof item === 'object') {
      for (const key of Object.keys(item)) walk(item[key]);
    }
  };
  walk(value);
  return parts.join(' ');
}

const INTERNAL_KEYS = new Set(['vector', 'embedding', 'embeddingVector', 'tokenCost', 'cost']);

export function normalizeGraph(graph) {
  if (!graph || typeof graph !== 'object' || graph.__sblNormalized === true) {
    return graph && graph.__sblNormalized === true ? graph : { episodes: [], nodes: [], edges: [], __sblNormalized: true };
  }
  const rawEpisodes = Array.isArray(graph.episodes) ? graph.episodes : [];
  const episodes = [];
  const epIndexById = new Map();
  const defs = [];
  const epRefs = new Map();
  let nextOrder = 0;
  for (let i = 0; i < rawEpisodes.length; i += 1) {
    const ep = rawEpisodes[i] ?? {};
    const epId = String(ep.id ?? ep.episodeId ?? ep.name ?? `E${i + 1}`);
    if (!epIndexById.has(epId)) {
      epIndexById.set(epId, episodes.length);
      episodes.push({ id: epId, index: episodes.length, time: String(ep.time ?? ep.date ?? ''), header: typeof ep.header === 'string' ? ep.header : '' });
    }
    const children = Array.isArray(ep.nodes) ? ep.nodes : (Array.isArray(ep.resources) ? ep.resources : []);
    for (const child of children) {
      if (typeof child === 'string') {
        epRefs.set(child, epId);
        continue;
      }
      if (child && typeof child === 'object') defs.push({ raw: child, epId, order: nextOrder });
      nextOrder += 1;
    }
  }
  const graphNodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  for (const rawNode of graphNodes) {
    if (!rawNode || typeof rawNode !== 'object') continue;
    const nid = String(rawNode.id ?? rawNode.resourceId ?? `N${nextOrder + 1}`);
    const epId = rawNode.episodeId ?? rawNode.episode ?? rawNode.episode_id ?? epRefs.get(nid) ?? null;
    defs.push({ raw: rawNode, epId, order: nextOrder });
    nextOrder += 1;
  }
  const topResources = Array.isArray(graph.resources) ? graph.resources : [];
  for (const rawNode of topResources) {
    if (!rawNode || typeof rawNode !== 'object') continue;
    const epId = rawNode.episodeId ?? rawNode.episode ?? rawNode.episode_id ?? null;
    defs.push({ raw: rawNode, epId, order: nextOrder });
    nextOrder += 1;
  }
  const byId = new Map();
  for (const def of defs) {
    const id = String(def.raw.id ?? def.raw.resourceId ?? `N${def.order + 1}`);
    const previous = byId.get(id);
    if (!previous) {
      byId.set(id, { raw: def.raw, epId: def.epId === undefined ? null : def.epId, order: def.order });
    } else {
      if ((previous.epId === null || previous.epId === '') && def.epId !== undefined && def.epId !== null && def.epId !== '') previous.epId = def.epId;
      if (Object.keys(def.raw).length > Object.keys(previous.raw).length) previous.raw = def.raw;
    }
  }
  let synthetic = null;
  const ensureSynthetic = (time) => {
    if (synthetic !== null) return synthetic;
    const id = episodes.length === 0 ? 'E0' : '__unepisoded__';
    synthetic = id;
    if (!epIndexById.has(id)) {
      epIndexById.set(id, episodes.length);
      episodes.push({ id, index: episodes.length, time: String(time ?? ''), header: '' });
    }
    return synthetic;
  };
  const nodes = [];
  for (const def of byId.values()) {
    const rawNode = def.raw;
    const id = String(rawNode.id ?? rawNode.resourceId ?? `N${def.order + 1}`);
    let epId = def.epId;
    if (epId === null || epId === undefined || epId === '') epId = ensureSynthetic(rawNode.time ?? rawNode.date ?? '');
    epId = String(epId);
    if (!epIndexById.has(epId)) {
      epIndexById.set(epId, episodes.length);
      episodes.push({ id: epId, index: episodes.length, time: String(rawNode.time ?? rawNode.date ?? ''), header: '' });
    }
    const vectorSource = rawNode.embedding ?? rawNode.embeddingVector ?? rawNode.vector;
    const vector = isVector(vectorSource) ? vectorSource.slice() : null;
    const publicRaw = {};
    for (const key of Object.keys(rawNode)) {
      if (INTERNAL_KEYS.has(key)) continue;
      publicRaw[key] = rawNode[key];
    }
    if (publicRaw.id === undefined) publicRaw.id = id;
    const explicitRaw = rawNode.tokenCost ?? rawNode.cost;
    const explicit = isNum(explicitRaw) && explicitRaw >= 0 ? explicitRaw : null;
    const length = JSON.stringify(publicRaw).length;
    const time = String(rawNode.time ?? rawNode.date ?? '');
    const type = String(rawNode.type ?? rawNode.resourceType ?? '');
    nodes.push({ id, episodeId: epId, episodeIndex: epIndexById.get(epId), order: def.order, type, time, cost: explicit, length, vector, raw: publicRaw });
  }
  const rawEdges = Array.isArray(graph['edges']) ? graph['edges'] : (Array.isArray(graph.links) ? graph.links : (Array.isArray(graph.references) ? graph.references : []));
  const edges = [];
  for (const rawEdge of rawEdges) {
    if (!rawEdge) continue;
    let from;
    let to;
    let edgeType = '';
    if (Array.isArray(rawEdge)) {
      from = rawEdge[0];
      to = rawEdge[1];
      edgeType = rawEdge[2] ?? '';
    } else {
      from = rawEdge.from ?? rawEdge.source ?? rawEdge.src;
      to = rawEdge.to ?? rawEdge.target ?? rawEdge.dst;
      edgeType = rawEdge.type ?? rawEdge.rel ?? rawEdge.label ?? '';
    }
    if (from === undefined || from === null || to === undefined || to === null) continue;
    edges.push({ from: String(from), to: String(to), type: String(edgeType) });
  }
  return { episodes, nodes, edges, __sblNormalized: true };
}

function nodeCost(node, charsPerToken) {
  if (node.cost !== null) return node.cost;
  return Math.max(1, Math.ceil(node.length / Math.max(1, charsPerToken)));
}

function costOfSelection(selected, charsPerToken, headerCost, gapCost) {
  const episodes = new Map();
  let total = 0;
  for (const node of selected) {
    total += nodeCost(node, charsPerToken);
    episodes.set(node.episodeId, node.episodeIndex);
  }
  total += episodes.size * headerCost;
  const indexes = Array.from(episodes.values()).sort((a, b) => a - b);
  let gaps = 0;
  for (let i = 1; i < indexes.length; i += 1) {
    if (indexes[i] > indexes[i - 1] + 1) gaps += 1;
  }
  return { total: total + gaps * gapCost, gaps };
}

export function selectSkeleton(input = {}) {
  const graph = normalizeGraph(input?.graph);
  const query = typeof input?.query === 'string' ? input.query : '';
  const tokenBudget = isNum(input?.tokenBudget) ? input.tokenBudget : 4000;
  const episodeHeaderCost = isNum(input?.episodeHeaderCost) ? input.episodeHeaderCost : 20;
  const gapCost = isNum(input?.gapCost) ? input.gapCost : 10;
  const charsPerToken = isNum(input?.charsPerToken) && input.charsPerToken > 0 ? input.charsPerToken : 4;
  const queryVector = isVector(input?.queryVector) ? input.queryVector : null;
  const scores = new Map();
  for (const node of graph.nodes) {
    let phi;
    if (queryVector !== null && node.vector !== null && queryVector.length === node.vector.length) phi = vectorSim(queryVector, node.vector);
    else phi = lexSim(query, textOf(node.raw));
    scores.set(node.id, phi);
  }
  const selected = [];
  const selectedIds = new Set();
  const activeEpisodes = new Set();
  while (selected.length < graph.nodes.length) {
    let best = null;
    let bestRho = null;
    for (const node of graph.nodes) {
      if (selectedIds.has(node.id)) continue;
      const phi = scores.get(node.id);
      const denom = nodeCost(node, charsPerToken) + (activeEpisodes.has(node.episodeId) ? 0 : episodeHeaderCost);
      let rho;
      if (denom === 0) rho = phi > 0 ? Infinity : (phi < 0 ? -Infinity : 0);
      else rho = phi / denom;
      let better = false;
      if (best === null) better = true;
      else if (rho !== bestRho) better = rho > bestRho;
      else better = cmpNode(node, best) < 0;
      if (better) {
        best = node;
        bestRho = rho;
      }
    }
    if (best === null) break;
    const prospective = [...selected, best];
    const cost = costOfSelection(prospective, charsPerToken, episodeHeaderCost, gapCost);
    if (cost.total <= tokenBudget + 1e-9) {
      selected.push(best);
      selectedIds.add(best.id);
      activeEpisodes.add(best.episodeId);
    } else break;
  }
  selected.sort(cmpNode);
  const hidden = graph.nodes.filter((node) => !selectedIds.has(node.id)).sort(cmpNode);
  const finalCost = costOfSelection(selected, charsPerToken, episodeHeaderCost, gapCost);
  const scoreObject = {};
  for (const [id, score] of scores.entries()) scoreObject[id] = score;
  return {
    selected: selected.map((node) => node.id),
    hidden: hidden.map((node) => node.id),
    cost: finalCost.total,
    gapCount: finalCost.gaps,
    activeEpisodes: graph.episodes.filter((ep) => activeEpisodes.has(ep.id)).sort((a, b) => a.index - b.index).map((ep) => ep.id),
    scores: scoreObject
  };
}

function episodeHeader(ep) {
  if (typeof ep.header === 'string' && ep.header.length > 0) return ep.header;
  return `## Episode ${ep.id}${ep.time ? ` (${ep.time})` : ''}`;
}

function resourceLine(node) {
  const typePart = node.type ? ` [${node.type}]` : '';
  const timePart = node.time ? ` @ ${node.time}` : '';
  return `resource ${node.id}${typePart}${timePart}: ${JSON.stringify(node.raw)}`;
}

export function buildContextFragment(input = {}) {
  const graph = normalizeGraph(input?.graph);
  if (graph.nodes.length === 0) return '';
  const selection = selectSkeleton({
    graph,
    query: input?.query ?? '',
    queryVector: input?.queryVector ?? null,
    tokenBudget: input?.tokenBudget,
    episodeHeaderCost: input?.episodeHeaderCost,
    gapCost: input?.gapCost,
    charsPerToken: input?.charsPerToken
  });
  const selectedIds = new Set(selection.selected);
  let retrievedList = [];
  if (Array.isArray(input?.retrieved)) retrievedList = input.retrieved;
  else if (input?.retrieved instanceof Set) retrievedList = Array.from(input.retrieved);
  const retrievedIds = new Set(retrievedList.map((item) => String(item)));
  const selectedNodes = graph.nodes.filter((node) => selectedIds.has(node.id)).sort(cmpNode);
  const visibleIds = new Set([...selectedIds, ...retrievedIds]);
  const hiddenNodes = graph.nodes.filter((node) => !visibleIds.has(node.id)).sort(cmpNode);
  const expandedNodes = graph.nodes.filter((node) => retrievedIds.has(node.id) && !selectedIds.has(node.id)).sort(cmpNode);
  const byEpisode = new Map();
  for (const node of selectedNodes) {
    const list = byEpisode.get(node.episodeId);
    if (list === undefined) byEpisode.set(node.episodeId, [node]);
    else list.push(node);
  }
  const activeEpisodes = graph.episodes.filter((ep) => byEpisode.has(ep.id)).sort((a, b) => a.index - b.index);
  const lines = [];
  let previousIndex = null;
  for (const ep of activeEpisodes) {
    if (previousIndex !== null && ep.index > previousIndex + 1) lines.push('[GAP]');
    lines.push(episodeHeader(ep));
    for (const node of byEpisode.get(ep.id)) lines.push(resourceLine(node));
    previousIndex = ep.index;
  }
  if (hiddenNodes.length > 0) lines.push(`[Hidden index] ${hiddenNodes.map((node) => node.id).join(', ')}`);
  if (expandedNodes.length > 0) {
    lines.push('[Expanded context]');
    for (const node of expandedNodes) lines.push(resourceLine(node));
  }
  return lines.join(String.fromCharCode(10));
}

function nodeMeta(node) {
  return { id: node.id, type: node.type, time: node.time, episodeId: node.episodeId };
}

export function searchNodes(graph, keywords) {
  const normalized = normalizeGraph(graph);
  const query = Array.isArray(keywords) ? keywords.join(' ') : String(keywords ?? '');
  if (query.trim().length === 0) return [];
  const hits = [];
  for (const node of normalized.nodes) {
    const score = lexSim(query, textOf(node.raw));
    if (score > 0) hits.push({ node, score });
  }
  hits.sort((left, right) => {
    if (left.score !== right.score) return right.score - left.score;
    return cmpNode(left.node, right.node);
  });
  return hits.map((hit) => ({ ...nodeMeta(hit.node), score: hit.score }));
}

export function followLinks(graph, id) {
  const normalized = normalizeGraph(graph);
  const from = String(id);
  const byId = new Map();
  for (const node of normalized.nodes) byId.set(node.id, node);
  const seen = new Set();
  const results = [];
  for (const edge of normalized.edges) {
    if (edge.from !== from) continue;
    const target = byId.get(edge.to);
    if (target === undefined || seen.has(target.id)) continue;
    seen.add(target.id);
    results.push({ ...nodeMeta(target), edgeType: edge.type });
  }
  return results;
}

function compareTime(a, b) {
  const left = Date.parse(String(a));
  const right = Date.parse(String(b));
  if (isNum(left) && isNum(right)) return left - right;
  const sa = String(a);
  const sb = String(b);
  if (sa < sb) return -1;
  if (sa > sb) return 1;
  return 0;
}

export function filterNodes(graph, filter = {}) {
  const normalized = normalizeGraph(graph);
  const from = typeof filter?.from === 'string' ? filter.from : '';
  const to = typeof filter?.to === 'string' ? filter.to : '';
  const type = typeof filter?.type === 'string' ? filter.type : '';
  const matches = [];
  for (const node of normalized.nodes) {
    if (type.length > 0 && node.type !== type) continue;
    if (from.length > 0) {
      if (node.time.length === 0 || compareTime(node.time, from) < 0) continue;
    }
    if (to.length > 0) {
      if (node.time.length === 0 || compareTime(node.time, to) > 0) continue;
    }
    matches.push(node);
  }
  matches.sort(cmpNode);
  return matches.map((node) => nodeMeta(node));
}

function requireText(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${label} must be a non-empty string`);
  return value.trim();
}

function optionalText(value, label) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error(`${label} must be a string`);
  return value;
}

function parseKeywords(value) {
  let list;
  if (Array.isArray(value)) {
    if (!value.every((item) => typeof item === 'string')) throw new Error('keywords array must contain strings');
    list = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) throw new Error('keywords must be non-empty');
    if (trimmed.startsWith('[')) {
      let parsed;
      try { parsed = JSON.parse(trimmed); } catch { throw new Error('keywords JSON array is invalid'); }
      if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) throw new Error('keywords JSON must be an array of strings');
      list = parsed;
    } else {
      list = [trimmed];
    }
  } else throw new Error('keywords must be a string or string array');
  const cleaned = list.map((item) => item.trim()).filter((item) => item.length > 0);
  if (cleaned.length === 0) throw new Error('keywords must be non-empty');
  return cleaned;
}

export const name = 'sbl-context-memory';
export const inject = ['systemPrompt', 'tools'];

export function apply(ctx, config = {}) {
  const numConfig = (value, fallback, positive) => {
    if (!isNum(value)) return fallback;
    if (value < 0) return fallback;
    if (positive && value === 0) return fallback;
    return value;
  };
  const tokenBudget = numConfig(config?.tokenBudget, 4000, false);
  const episodeHeaderCost = numConfig(config?.episodeHeaderCost, 20, false);
  const gapCost = numConfig(config?.gapCost, 10, false);
  const charsPerToken = numConfig(config?.charsPerToken, 4, true);
  const sectionOrder = isNum(config?.sectionOrder) ? config.sectionOrder : 80;
  const states = new Map();
  const emptyState = () => ({ graph: normalizeGraph({}), query: '', queryVector: null, retrieved: new Set() });
  const ensureState = (sessionId) => {
    const existing = states.get(sessionId);
    if (existing !== undefined) return existing;
    const created = emptyState();
    states.set(sessionId, created);
    return created;
  };
  const service = {
    loadGraph(input = {}) {
      const sessionId = asSid(input?.sessionId) ?? asSid(input?.session?.id) ?? DEFAULT_SESSION;
      const graph = normalizeGraph(input?.graph ?? {});
      const state = {
        graph,
        query: typeof input?.query === 'string' ? input.query : '',
        queryVector: isVector(input?.queryVector) ? input.queryVector.slice() : null,
        retrieved: new Set()
      };
      states.set(sessionId, state);
      return { loaded: true, sessionId, nodes: graph.nodes.length, episodes: graph.episodes.length };
    },
    setQuery(sessionId, query, queryVector) {
      const sid = asSid(sessionId) ?? DEFAULT_SESSION;
      const state = ensureState(sid);
      if (typeof query === 'string') state.query = query;
      if (isVector(queryVector)) state.queryVector = queryVector.slice();
      else if (queryVector === null) state.queryVector = null;
      return { sessionId: sid, query: state.query };
    },
    clear(sessionId) {
      if (sessionId === undefined || sessionId === null) states.clear();
      else states.delete(String(sessionId));
    }
  };
  ctx.provide('sblContextMemory', service);
  if (config?.graph) {
    states.set(DEFAULT_SESSION, {
      graph: normalizeGraph(config.graph),
      query: typeof config.query === 'string' ? config.query : '',
      queryVector: isVector(config.queryVector) ? config.queryVector.slice() : null,
      retrieved: new Set()
    });
  }
  const outputSpec = () => ({
    schema: {},
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
  });
  ctx.systemPrompt.section({
    name: 'sbl-context-memory',
    order: sectionOrder,
    text: (assembleCtx = {}) => {
      const sessionId = sessionIdOfAssemble(assembleCtx);
      const state = states.get(sessionId);
      const query = queryOfAssemble(assembleCtx) ?? state?.query ?? '';
      const graph = graphOfAssemble(assembleCtx) ?? state?.graph ?? null;
      if (graph === null) return '';
      const selectedVector = isVector(assembleCtx?.queryVector) ? assembleCtx.queryVector : (state?.queryVector ?? null);
      return buildContextFragment({
        graph,
        query,
        retrieved: state ? Array.from(state.retrieved) : [],
        tokenBudget,
        episodeHeaderCost,
        gapCost,
        charsPerToken,
        queryVector: selectedVector
      });
    }
  });
  ctx.tools.register({
    name: 'sbl_inspect_node',
    description: 'Return the full JSON resource for a node id and mark it visible in this session. Unknown ids return found=false.',
    parameters: { type: 'object', properties: { id: { type: 'string', description: 'Resource id' } }, required: ['id'] },
    output: outputSpec(),
    execute: async (args, exec) => {
      const id = requireText(args?.id, 'id');
      const sessionId = sessionIdOfExec(exec);
      const state = states.get(sessionId);
      if (state === undefined || state.graph.nodes.length === 0) return { tool: 'sbl_inspect_node', id, found: false, reason: 'no graph loaded for session' };
      const node = state.graph.nodes.find((item) => item.id === id);
      if (node === undefined) return { tool: 'sbl_inspect_node', id, found: false };
      state.retrieved.add(id);
      return { tool: 'sbl_inspect_node', id, found: true, episodeId: node.episodeId, type: node.type, time: node.time, resource: node.raw, markedVisible: true };
    }
  });
  ctx.tools.register({
    name: 'sbl_search_graph',
    description: 'Search pruned hidden nodes by keywords and mark matches visible in the next assembled context.',
    parameters: { type: 'object', properties: { keywords: { type: 'string', description: 'Keywords or a JSON string array of keywords' } }, required: ['keywords'] },
    output: outputSpec(),
    execute: async (args, exec) => {
      const keywords = parseKeywords(args?.keywords);
      const sessionId = sessionIdOfExec(exec);
      const state = states.get(sessionId);
      if (state === undefined || state.graph.nodes.length === 0) return { tool: 'sbl_search_graph', keywords, matches: [], reason: 'no graph loaded for session' };
      const selection = selectSkeleton({ graph: state.graph, query: state.query, queryVector: state.queryVector, tokenBudget, episodeHeaderCost, gapCost, charsPerToken });
      const visible = new Set(selection.selected);
      for (const id of state.retrieved) visible.add(id);
      const matches = searchNodes(state.graph, keywords.join(' ')).filter((match) => !visible.has(match.id));
      for (const match of matches) state.retrieved.add(match.id);
      return { tool: 'sbl_search_graph', keywords, matches, markedVisible: matches.map((match) => match.id) };
    }
  });
  ctx.tools.register({
    name: 'sbl_follow_links',
    description: 'Traverse outgoing explicit reference edges from a node id and mark linked targets visible in the next assembled context.',
    parameters: { type: 'object', properties: { id: { type: 'string', description: 'Source resource id' } }, required: ['id'] },
    output: outputSpec(),
    execute: async (args, exec) => {
      const id = requireText(args?.id, 'id');
      const sessionId = sessionIdOfExec(exec);
      const state = states.get(sessionId);
      if (state === undefined || state.graph.nodes.length === 0) return { tool: 'sbl_follow_links', id, found: false, neighbors: [], reason: 'no graph loaded for session' };
      const root = state.graph.nodes.find((item) => item.id === id);
      if (root === undefined) return { tool: 'sbl_follow_links', id, found: false, neighbors: [] };
      const neighbors = followLinks(state.graph, id);
      for (const neighbor of neighbors) state.retrieved.add(neighbor.id);
      return { tool: 'sbl_follow_links', id, found: true, neighbors, markedVisible: neighbors.map((neighbor) => neighbor.id) };
    }
  });
  ctx.tools.register({
    name: 'sbl_filter_time',
    description: 'Select nodes by inclusive date range and exact type, and mark matches visible in the next assembled context.',
    parameters: { type: 'object', properties: { from: { type: 'string', description: 'Inclusive lower date' }, to: { type: 'string', description: 'Inclusive upper date' }, type: { type: 'string', description: 'Exact resource type' } }, required: [] },
    output: outputSpec(),
    execute: async (args, exec) => {
      const from = optionalText(args?.from, 'from');
      const to = optionalText(args?.to, 'to');
      const type = optionalText(args?.type, 'type');
      const sessionId = sessionIdOfExec(exec);
      const state = states.get(sessionId);
      if (state === undefined || state.graph.nodes.length === 0) return { tool: 'sbl_filter_time', filters: { from, to, type }, matches: [], reason: 'no graph loaded for session' };
      const matches = filterNodes(state.graph, { from, to, type });
      for (const match of matches) state.retrieved.add(match.id);
      return { tool: 'sbl_filter_time', filters: { from, to, type }, matches, markedVisible: matches.map((match) => match.id) };
    }
  });
  ctx.effect(() => () => { states.clear(); });
}