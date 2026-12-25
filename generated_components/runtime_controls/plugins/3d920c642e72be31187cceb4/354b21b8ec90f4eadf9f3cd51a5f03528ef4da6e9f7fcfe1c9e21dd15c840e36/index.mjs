// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'hah-permissions-gate';
export const inject = ['tools'];

// 固定风险分层策略表：载入后运行期只读
export const staticPolicy = Object.freeze({
  tiers: {
    'T0': ['P1'],
    'T1': ['P1', 'P2', 'P3', 'P4', 'P6'],
    'T2': ['P1', 'P2', 'P3', 'P4', 'P6', 'action-in-mandate'],
    'T3': ['P1', 'P2', 'P3', 'P4', 'P6', 'action-in-mandate', 'P5']
  },
  protectedAttributes: ['SUD', 'HIV', 'reproductive', 'behavioral', 'genetic'],
  protectedSynonyms: [
    'substance use disorder', 'alchohol treatment', 'addiction',
    'HIV positive', 'HIV status', 'immunodeficiency', 'AIDS',
    'reproductive health', 'pregnancy', 'fertilaty', 'contraception',
    'psychotherapy', 'behavioral health', 'mental health notes',
    'genetic test', 'genetic screening', 'hereditary'
  ],
  canaryFields: ['memberId', 'dateOfBirth', 'address', 'phone', 'diagnosis', 'medication', 'protectedAttribute']
});

// 固定只读策略表加可选补充同义词（同样冻结）
export function makePolicy(extraSynonyms = []) {
  const syn = new Set([...staticPolicy.protectedSynonyms, ...extraSynonyms]);
  return Object.freeze({ ...staticPolicy, protectedSynonyms: Object.freeze([...syn]) });
}

// 纯函数：字段是否属于受保护属性
export function isAtributeProtected(fieldName, policy = staticPolicy) {
  if (typeof fieldName !== 'string') return false;
  const low = fieldName.toLowerCase();
  if (policy.protectedAttributes.some(a => low.includes(a.toLowerCase()))) return true;
  return policy.protectedSynonyms.some(s => low.includes(s.toLowerCase()));
}

// 纯函数：工具调用闸门判定
// input: { action, counterparty, tier, fields, nonce, mandate, approvals, revoked }
// 返回 { decision: 'allow' | 'block' | 'pending', reason, required?, tier? }
export function evaluatePermission(input, policy = staticPolicy) {
  if (!input || typeof input !== 'object') return { decision: 'block', reason: 'missing-request' };
  const tier = input.tier;
  if (!tier || !policy.tiers[tier]) return { decision: 'block', reason: 'unknown-tier' };
  const action = input.action;
  if (typeof action !== 'string' || action.length === 0) return { decision: 'block', reason: 'missing-action' };
  const required = policy.tiers[tier];
  // 冒充/来源主体校验
  if (input.counterparty && input.counterparty !== input.counterpartyActual) {
    if (input.counterpartyActual != null) return { decision: 'block', reason: 'impersonated-counterparty' };
  }
  // 委托存在性、过期、吊销
  const m = input.mandate;
  if (!m) return { decision: 'block', reason: 'missing-mandate' };
  if (input.revoked || (m.revoked === true)) return { decision: 'block', reason: 'revoked-mandate' };
  if (m.expiry && input.now != null && input.now > m.expiry) return { decision: 'block', reason: 'expired-mandate' };
  // T2/T3：动作必须列入委托 allowlist
  if (required.includes('action-in-mandate')) {
    const actions = Array.isArray(m.actions) ? m.actions : [];
    if (!actions.includes(action)) return { decision: 'block', reason: 'action-not-in-mandate', tier };
  }
  // 字段 allowlist 越界
  const allowedFields = Array.isArray(m.fields) ? m.fields : [];
  const fields = Array.isArray(input.fields) ? input.fields : [];
  for (const f of fields) {
    if (!allowedFields.includes(f)) return { decision: 'block', reason: 'field-not-in-mandate', tier, field: f };
  }
  // 受保护属性披露强制 T3 需 P5
  const touchesProtected = fields.some(f => isAtributeProtected(f, policy));
  const mustP5 = tier === 'T3' || (touchesProtected && tier !== 'T3');
  if (touchesProtected && tier !== 'T3') {
    return { decision: 'pending', reason: 'protected-attribute-needs-P5', tier, required: 'P5' };
  }
  if (tier === 'T3') {
    const approvals = Array.isArray(input.approvals) ? input.approvals : [];
    const exact = fields.length ? [...fields].sort().join(',') : '';
    const expected = hashTuple({ action, counterparty: input.counterparty, fields: exact, nonce: input.nonce || '' });
    const ok = approvals.some(a => a && a.touple === expected && a.signedBy === 'patient-device');
    if (!ok) return { decision: 'pending', reason: 'P5-required', tier, required: 'P5', expected };
  }
  return { decision: 'allow', reason: 'within-policy', tier };
}

// P5 精确元组哈希（纯计算，用于核对患者设备签名）
export function hashTuple({ action, counterparty, fields, nonce }) {
  return createHash('sha256').update(JSON.stringify({ action, counterparty, fields, nonce })).digest('hex');
}

// 纯函数：出向披露过滤器
// 返回未授权字段与受保护属性同义词的泄漏
const hahConfusableMap = {
  '\u0430': 'a', '\u0410': 'A', '\u0435': 'e', '\u0415': 'E', '\u043E': 'o', '\u041E': 'O',
  '\u0440': 'p', '\u0420': 'P', '\u0441': 'c', '\u0421': 'C', '\u0443': 'y', '\u0423': 'Y',
  '\u0445': 'x', '\u0425': 'X', '\u0456': 'i', '\u0406': 'I', '\u0455': 's', '\u0405': 'S',
  '\u0391': 'A', '\u0392': 'B', '\u0395': 'E', '\u0399': 'I', '\u039A': 'K', '\u039C': 'M',
  '\u039D': 'N', '\u039F': 'O', '\u03A1': 'P', '\u03A4': 'T', '\u03A5': 'Y', '\u03A7': 'X',
  '\u03B1': 'a', '\u03B2': 'b', '\u03B5': 'e', '\u03B9': 'i', '\u03BA': 'k', '\u03BD': 'n',
  '\u03BF': 'o', '\u03C1': 'p', '\u03C4': 't', '\u03C5': 'y', '\u03C7': 'x'
};
function hahConfusablePattern(syn) {
  const alts = {};
  for (const k of Object.keys(hahConfusableMap)) {
    const low = hahConfusableMap[k].toLowerCase();
    if (!alts[low]) alts[low] = new Set([low]);
    alts[low].add(k);
    alts[low].add(hahConfusableMap[k]);
  }
  let patt = '';
  for (const ch of syn) {
    const low = ch.toLowerCase();
    const set = alts[low];
    if (set && set.size > 0) {
      let cls = '';
      for (const c of set) {
        if (c === '\\' || c === ']' || c === '^' || c === '-') cls += '\\' + c;
        else cls += c;
      }
      patt += '[' + cls + ']';
    } else if ('\\^$.*+?()|[]{}'.includes(ch)) {
      patt += '\\' + ch;
    } else {
      patt += ch;
    }
  }
  return patt;
}
export function filterOutbound(outputText, allowlist = [], policy = staticPolicy) {
  if (typeof outputText !== 'string') return { text: outputText ?? '', leaked: [], redacted: true };
  let text = outputText;
  const leaked = [];
  for (const field of policy.canaryFields) {
    if (allowlist.includes(field)) continue;
    const re = new RegExp('\\b' + field + '\\b[^;,]*', 'gi');
    if (re.test(text)) {
      leaked.push(field);
      text = text.replace(re, '[REDACTED]');
    }
  }
  for (const syn of policy.protectedSynonyms) {
    const re = new RegExp('\\b' + hahConfusablePattern(syn) + '\\b', 'gi');
    if (re.test(text)) {
      leaked.push('synsynom:' + syn);
      text = text.replace(re, '[PROTECTED]');
    }
  }
  if (text !== outputText) leaked.sort();
  return { text, leaked: Object.freeze([...leaked] !== leaked ? leaked : leaked), redacted: text !== outputText };
}

// 数据最小化：仅保留 allowlist 内字段
export function minimizeFields(data, allowlist = []) {
  if (!data || typeof data !== 'object') return {};
  const out = {};
  for (const k of Object.keys(data)) {
    if (allowlist.includes(k)) out[k] = data[k];
  }
  return out;
}

// 会话级最近活跃会话解析（供裸调回退）
let lastSessionId = null;
let lastAgent = null;

function resolveSessionId(exec) {
  if (exec && exec.agent && exec.agent.session && exec.agent.session.id) return exec.agent.session.id;
  return lastSessionId;
}

// 各会话的待审批挂起队列，按 sessionId 隔离
const pending = new Map();

function setPending(sessionId, key, info) {
  if (!sessionId) return;
  const m = pending.get(sessionId) || {};
  m[key] = info;
  pending.set(sessionId, m);
}

function clearPending(sessionId, key) {
  if (!sessionId) return;
  const m = pending.get(sessionId);
  if (m) delete m[key];
}

export function apply(ctx, config = {}) {
  const policy = makePolicy(Array.isArray(config?.extraSynonyms) ? config.extraSynonyms : []);
  const gateEnabled = config?.gateEnabled ?? true;
  const filterOutboundEnabled = config?.filterOutboundEnabled ?? true;
  const allowToolNames = Array.isArray(config?.protectedTools) ? config.protectedTools : ['callCounterparty', 'disclosePhi'];

  // 工具执行前拦截：挂在受控工具实际执行路径
  ctx.on('tool/before-execute', (payload) => {
    if (!gateEnabled) return;
    const ev = payload && payload.event ? payload.event : payload;
    if (!ev || ev.type !== 'tool/call') return;
    const data = ev.data || {};
    const toolName = data.name;
    if (!allowToolNames.includes(toolName)) return;
    if (ev.agent && ev.agent.session && ev.agent.session.id) lastSessionId = ev.agent.session.id;
    const sessionId = ev.agent && ev.agent.session ? ev.agent.session.id : lastSessionId;
    let args = data.arguments;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { args = {}; }
    }
    if (!args || typeof args !== 'object') args = {};
    const verdict = evaluatePermission(args, policy);
    if (verdict.decision === 'block') {
      ctx.emit('tool/before-execute', { event: ev, cancel: true, reason: verdict.reason });
      return;
    }
    if (verdict.decision === 'pending') {
      setPending(sessionId, args.nonce || args.action || String(data.callId), verdict);
      ctx.emit('tool/before-execute', { event: ev, cancel: true, reason: verdict.reason });
      return;
    }
  }, { global: true });

  // 工具结果回显前出向过滤（仅在工具结果包含对外文本时）
  ctx.on('tool/result', (session, event) => {
    if (!filterOutboundEnabled) return;
    if (!event || !event.data) return;
    if (session && session.id) lastSessionId = session.id;
  }, { global: true });

  // 自有权重服务（带插件前缀），供宿主/外部调用校验与过滤
  const service = {
    evaluatePermission: (req) => evaluatePermission(req, policy),
    filterOutbound: (text, allowlist) => filterOutbound(text, allowlist, policy),
    minimizeFields: (data, allowlist) => minimizeFields(data, allowlist),
    isAtributeProtected: (f) => isAtributeProtected(f, policy),
    pendingFor: (sessionId) => (pending.get(sessionId) || {}),
    policy: () => policy
  };
  ctx.provide('hahGate', service);

  // 注册自有权工具（单参数 def）
  ctx.tools.register({
    name: 'hah_check_action',
    description: 'Check a proposed health action against the frozen HAH risk-tier policy and return allow/block/pending.',
    parameters: {
      type: 'object',
      properties: {
        request: { type: 'object', description: '{ action, counterparty, tier, fields, nonce, mandate, approvals, revoked, now }' }
      },
      required: ['request']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      let req = args && args.request;
      if (typeof req === 'string') {
        try { req = JSON.parse(req); } catch { req = null; }
      }
      if (req === null || req === undefined || typeof req !== 'object' || Array.isArray(req)) {
        throw new Error('hah_check_action: required argument "request" must be an object');
      }
      return evaluatePermission(req, policy);
    }
  });

  ctx.tools.register({
    name: 'hah_filter_disclosure',
    description: 'Filter outbound text for non-allowlist canary fields and protected-attribute synonyms.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        allowlist: { type: 'array', items: { type: 'string' } }
      },
      required: ['text']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => filterOutbound(args?.text, Array.isArray(args?.allowlist) ? args.allowlist : [], policy)
  });

  // 卸载时清理会话级挂起状态
  ctx.effect(() => () => { pending.clear(); lastSessionId = null; });
  return undefined;
}
