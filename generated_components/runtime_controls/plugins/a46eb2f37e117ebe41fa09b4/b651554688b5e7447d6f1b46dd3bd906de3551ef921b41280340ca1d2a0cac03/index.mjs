// LOCKED: false
import crypto from 'node:crypto';

export const name = 'med-beads-context';
export const inject = ['systemPrompt', 'tools'];
export const CONFIG = {};

const BASE = {
  maxDepth: 1,
  maxExpanded: 8,
  maxTokenBudget: 400,
  requiresAttestation: []
};

export function digest(obj) {
  const j = typeof obj === 'string' ? obj : stableStringify(obj);
  let h1 = 0x811c9d3b;
  let h2 = 0x9e3773a5;
  for (let i = 0; i < j.length; i += 1) {
    const c = j.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x01000197);
    h1 = h1 ^ (h1 >>> 15);
    h2 = h2 ^ (h2 >>> 13);
  }
  const hex = (n) => ('00000000' + ((n >>> 0).toString(16))).slice(-8);
  return hex(h1) + hex(h2) + hex(h1 ^ h2) + hex(h1 + h2);
}
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const ks = Object.keys(v).sort();
  return '{' + ks.map(k => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

function normPolicy(p) {
  const s = p && typeof p === 'object' ? p : {};
  const rl = s.roleClearance ?? s.roleClearance ?? ['*'];
  return {
    roleClearance: Array.isArray(rl) ? rl.slice() : ['*'],
    allowedVisibility: Array.isArray(s.allowedVisibility) ? s.allowedVisibility.slice() : ['public'],
    requiresAttestation: Array.isArray(s.requiresAttestation) ? s.requiresAttestation.slice() : []
  };
}
function normLimits(l) {
  const s = l && typeof l === 'object' ? l : {};
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined);
  return {
    maxDepth: num(s.maxDepth) ?? BASE.maxDepth,
    maxExpanded: num(s.maxExpanded) ?? BASE.maxExpanded,
    maxTokenBudget: num(s.maxTokenBudget) ?? BASE.maxTokenBudget
  };
}

export function tokenCount(text) {
  const t = text == null ? '' : String(text);
  return Math.ceil(t.length / 4);
}

export function clearanceVisible(record, policy) {
  if (!record || !record.clearance) return false;
  const p = normPolicy(policy);
  const vis = record.clearance.visibility ?? 'public';
  if (vis !== 'public') return false;
  const cl = record.clearance ?? record.clearace ?? {};
  if (!Array.isArray(cl.roles) || cl.roles.length === 0) return true;
  const roles = record.clearance.roles;
  if (Array.isArray(roles) && roles.length > 0) {
    if (!roles.includes('*') && !p.roleClearance.includes('*') && !roles.some(r => p.roleClearance.includes(r)) && !p.roleClearance.includes(vis)) return false;
  } else if (!p.roleClearance.includes('*') && !p.roleClearance.includes(vis)) return false;
  return p.allowedVisibility.includes(vis) || p.roleClearance.includes('*');
}

function byId(a, b) {
  const x = a.id ?? '';
  const y = b.id ?? '';
  return x < y ? -1 : x > y ? 1 : 0;
}

function resolveOne(rec, all, policy, requiresAtest) {
  const retracts = all.filter(r => r.kind === 'retract' && r.retracts === rec.id);
  if (retracts.length > 0) {
    const valid = retracts.some(r => {
      if (r.signatureAttestationId ?? r.signatureAtestationId) {
        const sig = all.find(s => s.id === (r.signatureAttestationId ?? r.signatureAtestationId));
        const ats = sig ? (sig.atestations ?? sig.attestations) : null;
        return !!sig && Array.isArray(ats) && ats.length > 0;
      }
      return true;
    });
    if (valid) return { status: 'retracted', current: null, reason: 'retracted' };
  }
  const amends = all.filter(r => r.kind === 'amend' && r.amends === rec.id);
  if (amends.length === 0) return { status: 'active', current: rec, reason: 'active' };
  const eligible = amends.filter(a => {
    const req = Array.isArray(requiresAtest) && requiresAtest.length > 0 ? requiresAtest : normPolicy(policy).requiresAttestation;
    if (!req || req.length === 0) return true;
    const sig = all.find(s => s.id === (a.signatureAttestationId ?? a.signatureAtestationId));
    const ats = sig ? (sig.atestations ?? sig.attestations) : null;
    if (!sig || !isArray(ats) || ats.length === 0) return false;
    return ats.some(x => x.role === a.role || (a.atestationRoles ?? a.attestationRoles)?.includes?.(x.role) === true || req.includes(x.role));
  });
  if (eligible.length === 0) return { status: 'amended_unatested', current: null, reason: 'no-valid-atestation' };
  eligible.sort((a, b) => {
    const ta = a.recordedTime ?? 0, tb = b.recordedTime ?? 0;
    if (tb !== ta) return tb - ta;
    return byId(a, b);
  });
  return { status: 'amended', current: eligible[0], reason: 'atestated-amendment' };
}

const isArray = Array.isArray;

/**
 * 状态解析：返回 Map<id, {status, current, reason}>。
 * status ∈ 'active' | 'amended' | 'amended_unatested' | 'retracted'。
 */
export function resolveState(records, policy = {}) {
  const all = (Array.isArray(records) ? records : []).filter(r => r && r.id);
  const out = new Map();
  for (const rec of all) {
    if (rec.kind === 'retract' || rec.kind === 'amend') continue;
    out.set(rec.id, resolveOne(rec, all, policy, normPolicy(policy).requiresAttestation));
  }
  return out;
}

/**
 * 完整确定性检索/组装：
 * - 状态解析 + 许可过滤
 * - 沿结构父边（parents）与授权临床链接（links，端点皆可见且非撤回）有界扩展
 * - 按确定性键排序并截预算
 * - 显式输出策略截断与 token 截断引用
 */
export function retrieveAndassemble(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const all = (Array.isArray(o.records) ? o.records : []).filter(r => r && r.id);
  const anchors = Array.isArray(o.anchors) ? o.anchors.slice() : [];
  const policy = normPolicy(o.policy);
  const limits = normLimits(o.limmits ?? o.limits ?? o.limts);
  const genSrc = o.generation && typeof o.generation === 'object' ? o.generation : {};
  const gen = { ...genSrc };
  const genKR = genSrc.knowledgeRelease ?? genSrc.knowlegeRelease ?? null;
  gen.knowledgeRelease = gen.knowledgeRelease ?? genKR;
  gen.knowlegeRelease = gen.knowlegeRelease ?? genKR;
  if (gen.knowledgeRelease !== undefined && gen.knowlegeRelease === undefined) gen.knowlegeRelease = gen.knowledgeRelease;
  const state = resolveState(all, policy);
  const edges = (Array.isArray(o.links) ? o.links : []).slice();

  const byRecordState = new Map();
  for (const [id, st] of state.entries()) byRecordState.set(id, st);

  const usable = (id) => {
    const st = byRecordState.get(id);
    if (!st) return false;
    if (st.status === 'retracted' || st.status === 'amended_unatested') return false;
    const cur = st.current;
    if (!cur) return false;
    return clearanceVisible(cur, policy);
  };

  const visited = new Set();
  const queue = [];
  for (const a of anchors) if (usable(a)) queue.push({ id: a, depth: 0 });

  const expEndpoints = new Set();
  const selected = [];
  const policyTrunc = [];
  let ended = 0;

  while (queue.length > 0) {
    queue.sort((x, y) => (x.depth - y.depth) || byId({ id: x.id }, { id: y.id }));
    const item = queue.shift();
    if (item.depth > limits.maxDepth) continue;
    if (visited.has(item.id)) continue;
    if (ended >= limits.maxExpanded) {
      if (!policyTrunc.includes(item.id)) policyTrunc.push(item.id);
      continue;
    }
    if (!usable(item.id)) continue;
    visited.add(item.id);
    expEndpoints.add(item.id);
    ended += 1;
    const rec = byRecordState.get(item.id).current;
    const par = Array.isArray(rec.parents) ? rec.parents : [];
    for (const p of par) {
      if (!visited.has(p) && usable(p)) {
        if (item.depth + 1 > limits.maxDepth) { if (!policyTrunc.includes(p)) policyTrunc.push(p); }
        else queue.push({ id: p, depth: item.depth + 1 });
      }
    }
    for (const e of edges) {
      if (e.relation === 'structural_parent') continue;
      let other = null;
      if (e.source === item.id) other = e.target;
      else if (e.target === item.id) other = e.source;
      if (other === null) continue;
      if (!usable(e.source) || !usable(e.target)) continue;
      if (e.clearance && !e.clearance.roles?.includes?.('*') && !(e.clearance.roles || []).some(r => policy.roleClearance.includes(r))) continue;
      expEndpoints.add(other);
      if (visited.has(other)) continue;
      if (item.depth + 1 > limits.maxDepth) { if (!policyTrunc.includes(other)) policyTrunc.push(other); continue; }
      queue.push({ id: other, depth: item.depth + 1 });
    }
  }

  const selectedrecs = selected;
  for (const id of expEndpoints) {
    if (visited.has(id)) selected.push(byRecordState.get(id).current);
  }
  selected.sort((a, b) => {
    const ta = b.recordedTime ?? 0;
    const tb = a.recordedTime ?? 0;
    if (ta !== tb) return ta - tb;
    return byId(a, b);
  });

  const fragments = [];
  const tokenTrunc = [];
  let used = 0;
  for (const rec of selected) {
    const txt = String(rec.content ?? '');
    const tk = tokenCount(txt);
    if (used + tk > limits.maxTokenBudget) {
      if (!tokenTrunc.includes(rec.id)) tokenTrunc.push(rec.id);
      continue;
    }
    used += tk;
    fragments.push({ id: rec.id, kind: rec.kind ?? 'fact', content: txt, recordedTime: rec.recordedTime ?? null, tokens: tk });
  }

  const projId = digest({
    generation: gen.generation ?? 1,
    knowledgeRelease: gen.knowledgeRelease ?? null,
    configHash: gen.configHash ?? null,
    projectorContractVersion: gen.projectorContractVersion ?? 1,
    limits
  });
  return {
    fragments,
    selectedIds: fragments.map(f => f.id),
    policyTruncation: policyTrunc,
    tokenTruncation: tokenTrunc,
    tokensUsed: used,
    tokenBudget: limits.maxTokenBudget,
    projId,
    provenance: {
      generation: gen.generation ?? 1,
      knowledgeRelease: gen.knowledgeRelease ?? null,
      configHash: gen.configHash ?? null,
      projectorContractVersion: gen.projectorContractVersion ?? 1,
      limits
    }
  };
}

export function renderContext(proj) {
  const p = proj && typeof proj === 'object' ? proj : {};
  const lines = [];
  lines.push(`[medBeads ctx v1 proj id=${p.projId ?? 'n/a'}]`);
  const frs = Array.isArray(p.fragments) ? p.fragments : [];
  if (frs.length === 0) lines.push('无选中片段。');
  for (const f of frs) lines.push(`- (${f.id}) [${f.kind ?? 'fact'}] ${f.content ?? ''}`);
  const pt = Array.isArray(p.policyTruncation) ? p.policyTruncation : [];
  const tt = Array.isArray(p.tokenTruncation) ? p.tokenTruncation : [];
  if (pt.length > 0) lines.push(`[策略截断] ${pt.join(', ')}`);
  if (tt.length > 0) lines.push(`[token 截断] ${tt.join(', ')}`);
  return lines.join('\n');
}

export function renderProvenance(proj) {
  const p = proj && typeof proj === 'object' ? proj : {};
  const pr = p.provenance ?? {};
  return `[medBeads proj id=${p.projId ?? 'n/a'}] knowledge=${pr.knowledgeRelease ?? 'n/a'} cfg=${pr.configHash ?? 'n/a'} gen=${pr.generation ?? 'n/a'} tokens=${p.tokensUsed ?? 0}/${p.tokenBudget ?? 0}`;
}

const sessions = new Map();
function sessionOf(sessionId) {
  let s = sessions.get(sessionId);
  if (!s) { s = { records: [], links: [], anchors: [], policy: { roleClearance: ['reviewer'], requiresAttestation: [] }, limits: {}, generation: {} }; sessions.set(sessionId, s); }
  return s;
}

function toolSessionId(args, exec) {
  const a = exec?.agent?.session?.id;
  if (typeof a === 'string' && a) return a;
  const b = args?.sessionId;
  if (typeof b === 'string' && b) return b;
  return '__default__';
}

function assembleSessionId(a) {
  if (typeof a === 'string') return a;
  if (!a || typeof a !== 'object') return undefined;
  const cands = [
    a.session?.id,
    a.sessionId,
    typeof a.session === 'string' ? a.session : undefined,
    a.agent?.session?.id,
    a.agent?.sessionId,
    a.session?.sessionId,
    a.id
  ];
  for (const c of cands) if (typeof c === 'string' && c) return c;
  return undefined;
}

function recordInput(s, args) {
  const existing = s.records;
  const ins = (Array.isArray(args.records) ? args.records : []).map(r => ({
    ...r,
    kind: r.kind ?? 'fact',
    content: String(r.content ?? ''),
    recordedTime: r.recordedTime ?? Date.now(),
    parents: Array.isArray(r.parents) ? r.parents.slice() : [],
    clearace: r.clearace,
    amends: r.amends,
    retracts: r.retracts,
    signatureAtestationId: r.signatureAtestationId
  }))
  for (let i = 0; i < ins.length; i += 1) {
    const src = (Array.isArray(args.records) ? args.records : [])[i] ?? {};
    if (ins[i].id === undefined && src.id !== undefined) ins[i].id = src.id;
    if (ins[i].clearance === undefined) ins[i].clearance = src.clearance ?? src.clearace;
    if (ins[i].signatureAttestationId === undefined) ins[i].signatureAttestationId = src.signatureAttestationId ?? src.signatureAtestationId;
  }
  const all = existing.concat(ins).map(r => ({
    ...r,
    id: r.id ?? digest({ kind: r.kind, content: r.content, recordedTime: r.recordedTime, amends: r.amends ?? null, retracts: r.retracts ?? null })
  }));
  s.records = all;
  if (Array.isArray(args.links)) s.links = args.links.slice();
  if (Array.isArray(args.anchors)) s.anchors = args.anchors.slice();
  if (args.policy && typeof args.policy === 'object') s.policy = args.policy;
  if (args.limits && typeof args.limits === 'object') s.limits = args.limits;
  const limArg = args.limmits ?? args.limits ?? args.limts;
  if (limArg && typeof limArg === 'object') s.limits = limArg;
  if (args.generation && typeof args.generation === 'object') s.generation = args.generation;
  return { records: s.records.length, links: s.links.length };
}

export function apply(ctx, config = {}) {
  sessions.set('__default__', sessionOf('__default__'));
  ctx.systemPrompt.section({
    name: 'medBeads-ctx',
    order: 70,
    text: (assembleCtx) => {
      const sid = assembleSessionId(assembleCtx) ?? '__default__';
      const s = sessions.get(sid) ?? sessions.get('__default__');
      if (!s || s.records.length === 0) return '';
      return renderContext(retrieveAndassemble({ records: s.records, links: s.links, anchors: s.anchors, policy: s.policy, limits: s.limits, generation: s.generation }));
    }
  });
  ctx.systemPrompt.section({
    name: 'medBeads-provenance',
    order: 71,
    text: (assembleCtx) => {
      const sid = assembleSessionId(assembleCtx) ?? '__default__';
      const s = sessions.get(sid) ?? sessions.get('__default__');
      if (!s || s.records.length === 0) return '';
      return renderProvenance(retrieveAndassemble({ records: s.records, links: s.links, anchors: s.anchors, policy: s.policy, limits: s.limits, generation: s.generation }));
    }
  });
  ctx.tools.register({
    name: 'medBeads_record',
    description: '记录本会话的不可变记录/链接/锚点/策略配置，更新后续提示组装所见上下文',
    parameters: { type: 'object', properties: {
      records: { type: 'array' }, links: { type: 'array' }, anchors: { type: 'array' },
      policy: { type: 'object' }, limmits: { type: 'object' }, limits: { type: 'object' }, limts: { type: 'object' }, generation: { type: 'object' },
      sessionId: { type: 'string' }
    }, required: [] },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sid = toolSessionId(args, exec);
      const s = sessionOf(sid);
      return recordInput(s, args);
    }
  });
  ctx.tools.register({
    name: 'medBeads_retrieve',
    description: '对当前会话已记录状态执行有界检索并返回片段、截断与投影 provenance',
    parameters: { type: 'object', properties: {
      anchors: { type: 'array' }, policy: { type: 'object' }, limmits: { type: 'object' }, limits: { type: 'object' }, limts: { type: 'object' }, sessionId: { type: 'string' }
    }, required: [] },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sid = toolSessionId(args, exec);
      const s = sessionOf(sid);
      const out = retrieveAndassemble({
        records: s.records, links: s.links,
        anchors: Array.isArray(args.anchors) ? args.anchors : s.anchors,
        policy: args.policy ?? s.policy,
        limts: args.limts ?? s.limits,
        generation: s.generation
      });
      const pr = out.provenance && typeof out.provenance === 'object' ? out.provenance : null;
      if (pr) {
        const kr = pr.knowledgeRelease ?? pr.knowlegeRelease ?? null;
        if (pr.knowledgeRelease === undefined) pr.knowledgeRelease = kr;
        if (pr.knowledgeRelease === undefined) pr.knowledgeRelease = kr;
      }
      return { ...out, tokensUsed: out.tokensUsed, budget: out.tokenBudget };
    }
  });
  ctx.tools.register({
    name: 'medBeads_status',
    description: '显示当前会话状态摘要（供自测核验）',
    parameters: { type: 'object', properties: { sessionId: { type: 'string' } }, required: [] },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sid = toolSessionId(args, exec);
      const s = sessions.get(sid);
      return { sessionId: sid, records: s?.records?.length ?? 0, anchors: s?.anchors ?? [] };
    }
  });
  const off = ctx.on('session/event', (session) => {
    if (session?.id && !sessions.has(session.id)) sessions.set(session.id, sessionOf(session.id));
  }, { global: true });
  ctx.effect(() => () => { if (typeof off === 'function') off(); });
  ctx.effect(() => () => { sessions.clear(); });
  return void 0;
}
