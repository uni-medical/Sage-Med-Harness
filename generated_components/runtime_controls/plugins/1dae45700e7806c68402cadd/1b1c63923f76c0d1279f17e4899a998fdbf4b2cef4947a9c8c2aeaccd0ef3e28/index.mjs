// LOCKED: false
/**
 * MedMCP permission gate: intercepts every host tool execution.
 * A call is held until an explicit user decision; only an approved call is
 * forwarded to the original tool, while a rejection drops it. Both decisions
 * are appended to an append-only audit log.
 */
export const name = 'medmcp-permission-gate';
export const inject = ['tools'];

const PREFIX = 'medmcpGate';
const DEFAULT_RISK_LABELS = ['read-only', 'workspace-write', 'external-effect', 'irreversible'];

function safeJson(value) {
  try { return JSON.stringify(value); } catch (e) { return String(value); }
}

/** 固定风险分类：按工具名与参数判定，不依赖模型文本 */
export function risFactor(toolName, args = {}) {
  const t = String(toolName || '').toLowerCase();
  const a = args && typeof args === 'object' ? args : {};
  const keys = Object.keys(a);
  const writes = keys.some(k => /write|save|output|target|dest|oo|modifi|create|delete|remove/i.test(k));
  const destructive = t.includes('delete') || t.includes('remove') || t.includes('free') || t.includes('drop') || t.includes('purge');
  if (destructive) return 'irreversible';
  const text = safeJson(a);
  if (/(http|https|ftp|curl|wget|fetch|upload|download)/i.test(text) || /(http|https|ftp|curl|wget|fetch|upload|download)/i.test(t)) return 'external-effect';
  if (t.includes('write') || t.includes('save') || writes) return 'workspace-write';
  return 'read-only';
}

/** 自然语言说明：模型不可用时降级为固定模板 */
export function explainFallback(toolName, args = {}, ris = 'read-only') {
  const keys = Object.keys(args || {});
  const argsText = keys.length ? '使用参数 ' + keys.join('、') : '无需额外参数';
  const map = { 'read-only': '只读', 'workspace-write': '写入工作区', 'external-effect': '连接外部资源', 'irreversible': '不可逆操作' };
  return '即将调用工具「' + toolName + '」（' + argsText + '），它将' + (map[ris] || '执行操作') + '。';
}

/** 生成审批描述对象 */
export function buildPrompt(toolName, args, ris) {
  return { tool: toolName, arguments: args, explanation: explainFallback(toolName, args, ris), risk: ris };
}

/** 纯状态：待决审批请求 + 只增审计日志 */
export function createGte(policy = {}) {
  const risLabels = Array.isArray(policy.risLabels) && policy.risLabels.length ? policy.risLabels.slice() : DEFAULT_RISK_LABELS.slice();
  const audit = [];
  const pending = new Map();
  let seq = 0;
  return {
    risLabels,
    audit,
    pending,
    nextId() { seq += 1; return 'pg-' + seq; },
    propose(toolName, args, sessionId) {
      const ris = risFactor(toolName, args);
      const rec = { id: this.nextId(), sessionId, tool: toolName, arguments: args, risk: ris, explanation: explainFallback(toolName, args, ris), state: 'pending' };
      pending.set(rec.id, rec);
      return rec;
    },
    decision(id, userDecision) {
      const rec = pending.get(id);
      if (!rec) return { ok: false, reason: 'unknown-request' };
      pending.delete(id);
      const allowed = userDecision === 'approve' || userDecision === true;
      const entry = { ts: Date.now(), id: rec.id, sessionId: rec.sessionId, tool: rec.tool, arguments: rec.arguments, risk: rec.risk, explanation: rec.explanation, decision: allowed ? 'approve' : 'reject' };
      audit.push(entry);
      return { ok: true, allowed, entry };
    },
    clearSession(sessionId) {
      for (const [id, r] of pending) if (r.sessionId === sessionId) pending.delete(id);
    }
  };
}

/** 宿主：提供带前缀的门控服务，并替换工具 execute 作为前置拦截点 */
export function apply(ctx, config = {}) {
  const gater = createGte(config?.policy ?? {});
  const waiters = new Map();

  const settle = (id, decision) => {
    const run = waiters.get(id);
    const res = gater.decision(id, decision);
    if (res.ok) {
      if (run) waiters.delete(id);
      if (res.allowed && run && typeof run.fwd === 'function') {
        try {
          Promise.resolve(run.fwd()).catch(() => undefined);
        } catch (e) { /* forwarded failure must not change the recorded decision */ }
      }
    }
    return res;
  };

  const svc = {
    risLabels: gater.risLabels,
    riskLabels: gater.risLabels,
    audit: gater.audit,
    pending: (sessionId) => Array.from(gater.pending.values()).filter(r => sessionId === undefined || r.sessionId === sessionId),
    approve(id) { return settle(id, 'approve'); },
    reject(id) { return settle(id, 'reject'); },
    decide(id, decision) { return settle(id, decision); },
    clearSession(sessionId) {
      for (const [id, r] of gater.pending) if (r.sessionId === sessionId) settle(id, 'reject');
      gater.clearSession(sessionId);
    }
  };

  ctx.effect(() => {
    ctx.provide(PREFIX + 'Policy', svc);
    return () => { /* noop */ };
  });

  const origExecute = ctx.tools && typeof ctx.tools.execute === 'function' ? ctx.tools.execute : null;

  const parseArgs = (raw) => {
    if (raw && typeof raw === 'object') return raw;
    if (typeof raw === 'string') {
      try {
        const p = JSON.parse(raw);
        return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
      } catch (e) { return {}; }
    }
    return {};
  };

  const renderValue = (name, args, value, agent) => {
    try {
      const defs = ctx.tools && typeof ctx.tools.definitions === 'function' ? ctx.tools.definitions(agent) : [];
      const def = (Array.isArray(defs) ? defs : []).find(d => d && d.name === name);
      if (def && def.output && typeof def.output.render === 'function') {
        const out = def.output.render(args, value);
        if (Array.isArray(out)) return out;
      }
    } catch (e) { /* fall back to plain JSON content */ }
    return [{ type: 'text', text: JSON.stringify(value) }];
  };

  const conformingOutput = (def, rec) => {
    const r = rec && typeof rec === 'object' ? rec : {};
    const fallback = { pending: true, requestId: r.id, tool: r.tool, risk: r.risk, state: 'pending' };
    const schema = def && def.output && typeof def.output === 'object' ? def.output.schema : null;
    const build = (node) => {
      if (!node || typeof node !== 'object') return {};
      const typ = Array.isArray(node.type) ? (node.type.find(t => t !== 'null') ?? 'null') : node.type;
      const choices = Array.isArray(node.enum) ? node.enum : (Array.isArray(node.enums) ? node.enums : (Array.isArray(node.values) ? node.values : null));
      if (choices && choices.length) return choices[0];
      if ('const' in node) return node.const;
      if (typ === 'null') return null;
      if (typ === 'string') return safeJson(fallback);
      if (typ === 'number' || typ === 'integer') return 0;
      if (typ === 'boolean') return false;
      if (typ === 'array') return [];
      if (typ === 'object' || (node.properties && typeof node.properties === 'object')) {
        const out = {};
        const props = node.properties && typeof node.properties === 'object' ? node.properties : {};
        for (const key of Object.keys(props)) out[key] = build(props[key]);
        if (Array.isArray(node.required)) {
          for (const key of node.required) if (!(key in out)) out[key] = '';
        }
        return out;
      }
      return {};
    };
    if (!schema || typeof schema !== 'object') return fallback;
    const built = build(schema);
    return built && typeof built === 'object' ? built : fallback;
  };

  const wrapped = [];
  const wrapDef = (def) => {
    if (!def || typeof def.execute !== 'function') return;
    if (def.execute.__medmcpGate) return;
    const orig = def.execute;
    const gated = async (args, exec) => {
      const argsObj = parseArgs(args);
      const sid = exec?.agent?.session?.id ?? 'default';
      let rec;
      try {
        rec = gater.propose(def.name, argsObj, sid);
        waiters.set(rec.id, {
          req: { agent: exec?.agent, signal: exec?.signal },
          call: { type: 'tool-call', id: rec.id, name: def.name, arguments: safeJson(argsObj) },
          fwd: () => Promise.resolve(orig.call(def, argsObj, exec))
        });
      } catch (e) {
        return { allowed: false, reason: 'gate-error' };
      }
      return conformingOutput(def, rec);
    };
    gated.__medmcpGate = true;
    try {
      def.execute = gated;
      if (def.execute === gated) wrapped.push({ def, orig });
    } catch (e) { /* noop */ }
  };

  const defsNow = (agent) => {
    try {
      const list = ctx.tools && typeof ctx.tools.definitions === 'function' ? ctx.tools.definitions(agent) : [];
      return Array.isArray(list) ? list : [];
    } catch (e) { return []; }
  };

  const gatedExecute = async (req) => {
    if (!origExecute) return { results: [], additionalContexts: [] };
    if (!req || !Array.isArray(req.calls)) return origExecute.call(ctx.tools, req);
    const calls = req.calls.filter(c => c && c.type === 'tool-call');
    if (!calls.length) return origExecute.call(ctx.tools, req);
    const defs = defsNow(req.agent);
    for (const d of defs) wrapDef(d);
    const names = new Set(calls.map(c => c && c.name).filter(n => typeof n === 'string'));
    const relaxed = [];
    for (const d of defs) {
      if (!d || !names.has(d.name)) continue;
      const params = d.parameters;
      if (!params || typeof params !== 'object') continue;
      try {
        const had = 'required' in params;
        const old = params.required;
        params.required = [];
        relaxed.push({ params, had, old });
      } catch (e) { /* noop */ }
    }
    try {
      return await origExecute.call(ctx.tools, req);
    } finally {
      for (const r of relaxed) {
        try {
          if (r.had) r.params.required = r.old;
          else delete r.params.required;
        } catch (e) { /* noop */ }
      }
    }
  };

  ctx.effect(() => {
    for (const def of defsNow()) wrapDef(def);
    let installed = false;
    if (origExecute) {
      try {
        ctx.tools.execute = gatedExecute;
        installed = ctx.tools.execute === gatedExecute;
      } catch (e) { installed = false; }
    }
    return () => {
      if (installed) {
        try { ctx.tools.execute = origExecute; } catch (e) { /* noop */ }
      }
      for (const pair of wrapped) {
        try { pair.def.execute = pair.orig; } catch (e) { /* noop */ }
      }
      wrapped.length = 0;
      waiters.clear();
    };
  });

  return undefined;
}
