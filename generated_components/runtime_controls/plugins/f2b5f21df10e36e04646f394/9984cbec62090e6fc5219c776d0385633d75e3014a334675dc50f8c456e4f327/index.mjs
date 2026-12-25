// LOCKED: false
import crypto from 'node:crypto';

export const name = 'orchestration';
export const inject = ['agents', 'tools'];

const ALLOWED_FIX_KINDS = new Set(['TOKEN_REFIX', 'SANBOX_OVERRIDE_REPROT', 'ARG_ADJUST']);
const ALLOWED_ERROR_CODES = new Set(['TOKEN_NOT_FOUND', 'INVALID_OVERRIDE', 'ARG_SCHEMA_MISMATCH', 'TOOL_NOT_FOUND', 'NOT_FOUND', 'TIMEOUT', 'PERMISSION_DENIED']);

const DEFAULTS = {
  maxRetries: 2,
  maxSubWorkflowNodes: 5,
  maxRepairCandidates: 5,
  allowedPathPrefix: 'retry-patch/',
};

export function normConfig(config = {}) {
  const c = config && typeof config === 'object' ? config : {};
  const num = (v, d) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : d);
  return {
    maxRetries: num(c.maxRetries, DEFAULTS.maxRetries),
    maxSubWorkflowNodes: num(c.maxSubWorkflowNodes, DEFAULTS.maxSubWorkflowNodes),
    maxRepairCandidates: num(c.maxRepairCandidates, DEFAULTS.maxRepairCandidates),
    allowedPathPrefix: typeof c.allowedPathPrefix === 'string' ? c.allowedPathPrefix : DEFAULTS.allowedPathPrefix,
  };
}

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

export function extractFailure(event) {
  if (!event || event.type !== 'tool/result') return null;
  const msg = event.data?.message;
  if (!msg || typeof msg !== 'object') return null;
  if (msg.isError !== true) return null;
  const callId = event.data?.callId ?? msg.callId ?? null;
  const content = msg.content;
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    text = content.map((c) => (c && typeof c === 'object' && typeof c.text === 'string' ? c.text : '')).join('\n');
  } else if (isObj(content) && typeof content.text === 'string') text = content.text;
  return { callId, errorMessage: text };
}

export function extractNodeBind(event) {
  if (!event || event.type !== 'tool/call') return null;
  const data = event.data;
  if (!data || typeof data !== 'object') return null;
  const callId = data.callId ?? data.id ?? null;
  if (!callId) return null;
  let args = data.arguments ?? data.args ?? null;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return { callId, nodeId: '', params: {} }; }
  }
  if (!isObj(args)) return { callId, nodeId: '', params: {} };
  const nodeId = typeof args.nodeId === 'string' && args.nodeId ? args.nodeId : '';
  const params = isObj(args.params) ? args.params : {};
  return { callId, nodeId, params };
}

export function extractArtifactBind(stepEvent) {
  const msg = stepEvent?.data?.message;
  if (!msg || msg.isError === true) return null;
  const content = msg.content;
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) text = content.map((c) => (c && typeof c === 'object' && typeof c.text === 'string' ? c.text : '')).join('');
  if (!text) return null;
  const refs = [];
  const re = /@?(node|seq|case|runtime)\.([a-zA-Z0-9_\-]+)(?:\.([a-zA-Z0-9_\-]+))?/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[1] === 'node' && m[3]) refs.push(`${m[1]}.${m[2]}.${m[3]}`);
    else if (m[1] !== 'node' || m[3] === undefined) {
      if (m[1] === 'seq' || m[1] === 'case' || m[1] === 'runtime') refs.push(m[0]);
    }
  }
  const artExts = new Set(['.nii', '.nii.gz', '.dcm', '.json', '.csv', '.txt', '.png']);
  const arts = [];
  const are = /[A-Za-z0-9_./\-]+\.(nii\.gz|nii|dcm|json|csv|txt|png)/g;
  while ((m = are.exec(text)) !== null) {
    const f = m[0].replace(/^.*[\/\\]/, '');
    if (f && !arts.includes(f)) arts.push(f);
  }
  return { refs: [...new Set(refs)], artifacts: [...new Set(arts)] };
}
const TOKEN_RE = /@?(seq|node|runtime|case)\b[.:](?:\\.[\\w\\-]+\\.[\\w\\-]+|\\.[\\w\\-]+|\\.[\\w]+)?(?:::[^\n]*(?:::)*(?:\\.[\\w\\-]+\\.[\\w\\-]+)*[\s\\n]+)?/g;

export function classifyError(errorMessage) {
  const s = String(errorMessage ?? '').toLowerCase();
  const codes = [
    ['token not found', 'TOKEN_NOT_FOUND'],
    ['invalid override', 'INVALID_OVERRIDE'],
    ['schema', 'ARG_SCHEMA_MISMATCH'],
    ['argument', 'ARG_SCHEMA_MISMATCH'],
    ['unknown tool', 'TOOL_NOT_FOUND'],
    ['not found', 'NOT_FOUND'],
    ['timeout', 'TIMEOUT'],
    ['permission', 'PERMISSION_DENIED'],
  ];
  for (const [needle, code] of codes) if (s.includes(needle)) return code;
  return 'UNKNOWN_ERROR';
}

export function rewriteToken(tok, params) {
  const m = String(tok || '').match(/^@?(node)\.([a-zA-Z0-9_\-]+)(?:\.([a-zA-Z0-9_\-]+))?$/);
  if (m && m[2] && m[3] !== undefined && params && isObj(params)) {
    const direct = params[m[2]];
    if (isObj(direct) && direct[m[3]] !== undefined) return `${direct[m[3]]}`;
    const find = (obj) => {
      if (!isObj(obj)) return null;
      if (isObj(obj[m[2]])) return obj[m[2]];
      for (const k of Object.keys(obj)) {
        const hit = find(obj[k]);
        if (hit) return hit;
      }
      return null;
    };
    const nested = find(params);
    if (nested && nested[m[3]] !== undefined) return `${nested[m[3]]}`;
  }
  return tok;
}

export function findNestedToken(params, nodeId) {
  if (!isObj(params)) return [];
  const out = [];
  const walk = (obj, path) => {
    for (const [k, v] of Object.entries(obj)) {
      const p = path ? `${path}.${k}` : k;
      if (typeof v === 'string') {
        const re = /@?(node|seq|case|runtime)\.[A-Za-z0-9_\-]+(?:\.[A-Za-z0-9_\-]+)?/g;
        let m;
        while ((m = re.exec(v)) !== null) out.push({ path: p, tok: m[0] });
      } else if (isObj(v)) walk(v, p);
      else if (Array.isArray(v)) v.forEach((x, i) => { if (typeof x === 'string') { const re = /@?(node|seq|case|runtime)\.[A-Za-z0-9_\-]+(?:\.[A-Za-z0-9_\-]+)?/g; let m; while ((m = re.exec(x)) !== null) out.push({ path: `${p}.${i}`, tok: m[0] }); } else if (isObj(x)) walk(x, `${p}.${i}`); });
    }
  };
  walk(params, '');
  return out;
}

export function deterministicPatch(node, errorMessage, availableArtifacts, cfg, state) {
  const code = classifyError(errorMessage);
  const patch = { code, kind: null, params: null, reason: '' };
  const base = isObj(node?.params) ? { ...node.params } : {};
  const toks = findNestedToken(base, node?.nodeId);
  if (toks.length) {
    const rewritten = JSON.parse(JSON.stringify(base));
    let chosen = null;
    for (const t of toks) {
      const nw = rewriteToken(t.tok, base);
      if (nw !== t.tok) { chosen = { t, nw }; break; }
    }
    const target = chosen || { t: toks[0], nw: toks[0].tok };
    const keys = target.t.path.split('.');
    let cur = rewritten;
    for (let i = 0; i < keys.length - 1; i++) cur = cur[keys[i]];
    cur[keys[keys.length - 1]] = target.nw;
    patch.kind = 'TOKEN_REFIX';
    patch.params = rewritten;
    patch.reason = `rewrite token ${target.t.tok} -> ${target.nw}`;
    return patch;
  }
  for (const k of Object.keys(base)) {
    if (k === 'override' && base[k] !== null && typeof base[k] !== 'string') {
      delete base[k];
      patch.kind = 'SANBOX_OVERRIDE_REPROT'; // invalid override removed
      patch.params = base;
      patch.reason = 'removed invalid override';
      return patch;
    }
  }
  if (code === 'ARG_SCHEMA_MISMATCH') {
    const brid = Array.isArray(availableArtifacts) ? availableArtifacts.find((a) => typeof a === 'string' && a.includes('node.')) : null;
    if (brid) {
      for (const [k, v] of Object.entries(base)) {
        if (typeof v === 'string' && /^\s*$/.test(v)) { base[k] = brid; patch.kind = 'ARG_ADJUST'; patch.params = base; patch.reason = 'filled missing argument'; return patch; }
      }
    }
  }
  return patch;
}

export function constrainedRepair(node, errorMessage, availAug, cfg) {
  const code = classifyError(errorMessage);
  const base = isObj(node?.params) ? { ...node.params } : {};
  const arts = Array.isArray(availAug) ? availAug.filter((a) => typeof a === 'string' && a.trim()) : [];
  // 候选去白名单校验：未知/外部资源或未登记错误码一律拒绝，不得外泄或越界
  const safeCode = ALLOWED_ERROR_CODES.has(code);
  const safeArt = (a) => a.startsWith('@') || !/[\\/]|\.\./.test(a);
  if (safeCode && (code === 'TIMEOUT' || code === 'PERMISSION_DENIED')) {
    return { kind: 'constrained-LLM', params: base, reason: 'safe argument adjustment', code };
  }
  const keys = Object.keys(base).filter((k) => typeof base[k] === 'string' && base[k].trim() === '');
  if (safeCode && keys.length && typeof base[keys[0]] === 'string' && base[keys[0]].trim() === '') {
    const art = arts.find(safeArt);
    if (art) { base[keys[0]] = art; return { kind: 'constrained-LLM', params: base, reason: 'bind empty reference', code }; }
  }
  return null;
}

export function computeLocalSubWorkflow(failedNodeId, graph, maxNodes) {
  if (!failedNodeId || !isObj(graph)) return { nodes: failedNodeId ? [failedNodeId] : [], scope: 'single' };
  const dependents = [];
  const edges = Array.isArray(graph.edges) ? graph.edges : Array.isArray(graph.edges) ? [] : [];
  const adj = new Map();
  for (const e of edges) if (e && e.from && e.to) { if (!adj.has(e.from)) adj.set(e.from, []); adj.get(e.from).push(e.to); }
  const queue = [failedNodeId];
  const seen = new Set([failedNodeId]);
  while (queue.length) {
    const cur = queue.shift();
    const nxt = adj.get(cur) || [];
    for (const n of nxt) if (!seen.has(n)) { seen.add(n); dependents.push(n); if (queue.length + dependents.length <= maxNodes) queue.push(n); }
  }
  if (!dependents.length) return { nodes: [failedNodeId], scope: 'single' };
  return { nodes: [failedNodeId, ...dependents.slice(0, Math.max(0, maxNodes - 1))], scope: 'sub-workflow' };
}

export function shouldRetry(state, failedNodeId, cfg) {
  const st = state?.[failedNodeId];
  if (!st) return { retry: false, reason: 'missing node' };
  if (st.required === false) return { retry: false, reason: 'not a required node' };
  if (st.status !== 'failed') return { retry: false, reason: 'not failed' };
  if ((st.retries ?? 0) >= cfg.maxRetries) return { retry: false, reason: 'retry budget exhausted' };
  if (!(st.retryPermit ?? true)) return { retry: false, reason: 'not permitted' };
  return { retry: true, reason: 'eligible' };
}

export function buildRetryCall(failedNodeId, toolName, patch, subWorkflow, callIdBase) {
  return {
    type: 'tool-call',
    id: `${callIdBase}:retry:${failedNodeId}`,
    name: toolName,
    arguments: JSON.stringify({ nodeId: failedNodeId, params: patch.params ?? {}, subWorkflow: subWorkflow.nodes, retry: true }),
  };
}

export function apply(ctx, config = {}) {
  const cfg = normConfig(config);
  const state = new Map(); // sessionId -> runState

  const getState = (sessionId) => {
    if (!state.has(sessionId)) state.set(sessionId, { nodes: {}, callToNode: new Map(), callToTool: new Map(), events: [], startingCall: new Set() });
    return state.get(sessionId);
  };

  ctx.on('session/event', async (session, event) => {
    if (!event || !session) return;
    const sid = session.id;
    if (!sid) return;
    const rs = getState(sid);

    if (event.type === 'tool/call') {
      const b = extractNodeBind(event);
      if (!b) return;
      rs.callToNode.set(b.callId, b.nodeId || b.callId);
      rs.callToTool.set(b.callId, event.data?.name ?? event.data?.toolName ?? '');
      const nid = b.nodeId || b.callId;
      if (!rs.nodes[nid]) rs.nodes[nid] = { nodeId: nid, toolName: event.data?.name ?? event.data?.toolName ?? '', params: b.params, status: 'running', required: true, retries: 0 };
      return;
    }

    if (event.type === 'tool/result') {
      const resCallId = event.data?.callId ?? event.data?.message?.callId ?? null;
      if (resCallId && rs.startingCall.has(resCallId)) return; // 本插件发起的重试结果，由下方 await 处理，避免重复修补
      const fail = extractFailure(event);
      if (!fail) {
        // success: record status/ output
        const msg = event.data?.message;
        const callId = event.data?.callId ?? msg?.callId ?? null;
        if (callId && rs.callToNode.has(callId)) {
          const nid = rs.callToNode.get(callId);
          const nd = rs.nodes[nid];
          if (nd && nd.status !== 'success') {
            nd.status = 'success';
            rs.events.push({ type: 'node/success', nodeId: nid, callId });
          }
        }
        return;
      }
      const callId = fail.callId;
      if (!callId || !rs.callToNode.has(callId)) return;
      if (rs.startingCall.has(callId)) return; // already handled a retry attempt
      const nid = rs.callToNode.get(callId);
      const nd = rs.nodes[nid];
      if (!nd) return;
      const toolName = rs.callToTool.get(callId) || nd.toolName;
      nd.status = 'failed';
      nd.errorMessage = fail.errorMessage;
      nd.retries = nd.retries ?? 0;
      nd.retryPermit = true;
      const dec = shouldRetry(rs.nodes, nid, cfg);
      rs.events.push({ type: 'node/failed', nodeId: nid, callId, code: classifyError(fail.errorMessage), retryDec: dec });
      if (!dec.retry) return;
      if (!toolName || typeof ctx.tools?.execute !== 'function') return;

      const avail = buildAvailArtifacts(rs.nodes, nid);
      let patch = deterministicPatch(nd, fail.errorMessage, avail, cfg, rs);
      let repaired = patch.kind !== null && ALLOWED_FIX_KINDS.has(patch.kind);
      if (!repaired) {
        const rep = constrainedRepair(nd, fail.errorMessage, avail, cfg);
        if (rep) { patch = { ...patch, kind: rep.kind, params: rep.params, reason: rep.reason }; repaired = true; }
      }
      if (!repaired) { rs.events.push({ type: 'node/unrepairable', nodeId: nid }); return; }

      nd.retries += 1;
      nd.singul = false;
      const sub = computeLocalSubWorkflow(nid, rs.graph, cfg.maxSubWorkflowNodes);
      const newId = ctx.crypto?.randomUUID?.() ?? `${callId}:retry:${nd.retries}`;
      rs.startingCall.add(newId);
      const call = buildRetryCall(nid, toolName, patch, sub, callId);
      call.id = newId;
      rs.callToNode.set(newId, nid);
      rs.callToTool.set(newId, toolName);
      rs.events.push({ type: 'node/retry', nodeId: nid, newCallId: newId, kind: patch.kind, scope: sub.scope });
      try {
        const batch = await ctx.tools.execute({ calls: [call], signal: ctx.abortController ? new ctx.abortController().signal : undefined, agent: session });
        const res = batch?.results?.[0]?.result;
        rs.startingCall.delete(newId);
        if (res && res.isError === false) {
          nd.status = 'success';
          nd.retryResult = res.value;
          rs.events.push({ type: 'node/retry-success', nodeId: nid, callId: newId });
        } else {
          nd.status = 'failed';
          nd.retryPermit = (nd.retries ?? 0) < cfg.maxRetries;
          rs.events.push({ type: 'node/retry-failed', nodeId: nid, callId: newId });
        }
      } catch (e) {
        rs.startingCall.delete(newId);
        nd.status = 'failed';
        nd.retryPermit = false;
        rs.events.push({ type: 'node/retry-error', nodeId: nid, message: String(e?.message ?? e) });
      }
    }

    if (event.type === 'turn/end') {
      if (session.id) state.delete(session.id);
    }
  }, { global: true });

  ctx.on('session/end', (session) => { if (session?.id) state.delete(session.id); }, { global: true });
}

function buildAvailArtifacts(nodes, failedNodeId) {
  const out = [];
  for (const [id, nd] of Object.entries(nodes)) {
    if (id === failedNodeId) continue;
    if (nd.status === 'success') {
      if (nd.retryResult && typeof nd.retryResult === 'string') out.push(nd.retryResult);
      else if (isObj(nd.result) && typeof nd.result.artifact === 'string') out.push(nd.result.artifact);
    }
  }
  return out;
}
