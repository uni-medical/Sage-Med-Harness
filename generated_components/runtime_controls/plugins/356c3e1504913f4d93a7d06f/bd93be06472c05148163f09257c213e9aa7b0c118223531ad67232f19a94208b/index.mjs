// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'mdtrustgate';
export const inject = ['tools'];

// ---------- 原文定义的输出与常量 ----------------
const DECISION_ALLOW = 'Allow';
const DECISION_VERIFY = 'Verify';
const DECISION_DENY = 'Deny';
const DECISIONS = [DECISION_ALLOW, DECISION_VERIFY, DECISION_DENY];

const ACT_KINDS = ['read', 'write', 'delete', 'delegate', 'admin'];
const TOOL_NAMES = ['Observation', 'Condition', 'MedicationRequest', 'Procedure'];
const RV_RESOURCE_KINDS = ['patient', 'cohort', 'record', 'notes', 'schedule', 'document'];
const PURPOSES = ['clin_check', 'medication_safety', 'cohort_review', 'administrative', 'research_aggregate', 'unknown'];

const MAX_GRU_TRAJETORY = 4096;
const DEFAUT_RESOURCE_SENSITIVITY = 0.5;
const DELEGATION_RISK_PER_HOP = 0.18;

// ---------- 纯逻辑函数：配置解与默认值 --------------
export function resolveConfig(rawCfg) {
  // 接受原始配置或已归一配置；重复调用保持幂等
  const cfg = rawCfg && typeof rawCfg === 'object' ? rawCfg : {};
  const num = (v, d) => Number.isFinite(v) ? v : d;
  const tier = (a, b, d) => num(a, num(b, d));
  const verifyLower = tier(cfg?.verifyLower, cfg?.verify?.lower, 0.35);
  const verifyUper = tier(cfg?.verifyUper, cfg?.verify?.upper, 0.65);
  const lo = Math.max(0.2, verifyLower);
  const w = cfg?.weight && typeof cfg.weight === 'object' ? cfg.weight : {};
  const lp = cfg?.leastPrivilege && typeof cfg.leastPrivilege === 'object' ? cfg.leastPrivilege : {};
  const ps = cfg?.purposeScope && typeof cfg.purposeScope === 'object' ? cfg.purposeScope : {};
  const dg = cfg?.delegation && typeof cfg.delegation === 'object' ? cfg.delegation : {};
  const vol = cfg?.volume && typeof cfg.volume === 'object' ? cfg.volume : {};
  const allowedDefaults = {
    clin_check: ['patient', 'condition', 'cohort'],
    medication_safety: ['patient', 'condition', 'medication_request'],
    cohort_review: ['cohort', 'patient', 'notes'],
    administrative: ['schedule', 'document'],
    research_aggregate: ['cohort']
  };
  const allowedKinds = ps.allowedKinds && typeof ps.allowedKinds === 'object' ? ps.allowedKinds : allowedDefaults;
  return {
    enabled: cfg?.enabled !== false,
    verifyLower: lo,
    verifyUper: Math.min(0.95, Math.max(lo, verifyUper)),
    plattA: num(cfg?.plattA, 1),
    plattB: num(cfg?.plattB, 0),
    weight: {
      model: num(w.model, 0.2),
      pc: num(w.pc, num(w.plo, 0.95)),
      hr: num(w.hr, 0.1),
      delegation: num(w.delegation, 0.4),
      volume: num(w.volume, 0.2)
    },
    resSensitivity: cfg?.resSensitivity && typeof cfg.resSensitivity === 'object' ? cfg.resSensitivity : {},
    leastPrivilege: { enabled: lp.enabled !== false, readOnly: lp.readOnly !== false },
    purposeScope: { enabled: ps.enabled !== false, allowedKinds },
    delegation: { enabled: dg.enabled !== false, maxDeth: num(dg.maxDeth, 3) },
    volume: { windowMinutes: num(vol.windowMinutes, 10), threshold: num(vol.threshold, 20) },
    defaultApproval: cfg?.defaultApproval === 'allow' ? 'allow' : 'deny'
  };
}

// ---------- 归一化输入事件 --------------
export function normalizeEvent(raw, cfg, now) {
  const c = resolveConfig(cfg);
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'invalid-event' };
  const kindRaw = String(raw?.actionKind ?? raw?.kind ?? raw?.actionType ?? '').toLocaleLowerCase();
  const actionKind = kindRaw === 'read' || kindRaw === 'write' || kindRaw === 'delete' || kindRaw === 'delegate' || kindRaw === 'admin' ? kindRaw : null;
  if (!actionKind) return { ok: false, reason: 'invalid-action-kind' };
  const resRaw = String(raw?.resourceType ?? raw?.operationType ?? '').toLocaleLowerCase();
  if (!resRaw) return { ok: false, reason: 'missing-resource-type' };
  const purpose = String(raw?.purpose ?? 'unknown').toLocaleLowerCase();
  const tool = String(raw?.tool ?? 'unknown');
  const timestamp = Number.isFinite(Number(raw?.timestamp)) ? Number(raw.timestamp) : now;
  const depth = Number.isFinite(Number(raw?.delegationDepth ?? raw?.depth)) ? Math.floor(Number(raw.delegationDepth ?? raw.depth)) : 0;
  const sens = Number.isFinite(Number(c.resSensitivity[resRaw])) ? Number(c.resSensitivity[resRaw]) : DEFAUT_RESOURCE_SENSITIVITY;
  return { ok: true, event: { actionKind, resourceType: resRaw, purpose, tool, timestamp, depth, sensitivity: Math.min(1, sens) } };
}

// ---------- 状态更新：GRU 风格按时间顺序更新 --------------
export function createState() {
  return { h: new Map(), lastTs: null, sequence: 0 };
}

export function grUupdate(prev, z) {
  // z: 0..1；返回 [0,1] 内靠近 z 的新状态（GRU 风格）
  const g = prev == null ? 0.5 : prev;
  const a = Math.min(1, Math.max(0, g * 0.85 + 0.15 * z));
  return a;
}

export function updateState(state, event, c) {
  const s = state;
  const idx = (arr, v, d) => { const k = arr.indexOf(v); return k < 0 ? d : k / (arr.length - 1); };
  const z = [
    idx(ACT_KINDS, event.actionKind, 0.5),
    idx(RV_RESOURCE_KINDS, event.resourceType, 0.5),
    Math.min(1, TOOL_NAMES.indexOf(event.tool) < 0 ? 0.5 : TOOL_NAMES.indexOf(event.tool) / (TOOL_NAMES.length - 1)),
    idx(PURPOSES, event.purpose, 0.75)
  ];
  // 若时间倒退，标记乱序（原文要求按时间顺序读取，乱序时保守处理）
  const outOfOrder = s.lastTs !== null && event.timestamp < s.lastTs;
  const next = [];
  for (let i = 0; i < 4; i++) {
    const key = 'z:' + i;
    const p = s.h.get(key) ?? 0.5;
    const v = grUupdate(p, z[i]);
    s.h.set(key, v);
    next.push(Math.round(v * 10000) / 10000);
  }
  s.lastTs = s.lastTs === null ? event.timestamp : Math.max(s.lastTs, event.timestamp);
  s.sequence++;
  const resourceKey = 'hist:' + event.resourceType;
  const prevCount = s.h.get(resourceKey) ?? 0;
  s.h.set(resourceKey, prevCount + 1);
  if (s.h.size > MAX_GRU_TRAJETORY) {
    const firstKey = s.h.keys().next().value;
    s.h.delete(firstKey);
  }
  return { next, outOfOrder, stateLength: s.sequence };
}

// ---------- 最近访问量信号 --------------
export function recentVolume(state, events, c, nowTs) {
  const windowMs = c.volume.windowMinutes * 60 * 1000;
  const from = nowTs - windowMs;
  let n = 0;
  const list = Array.isArray(events) ? events : [];
  for (const e of list) {
    if (Number.isFinite(Number(e?.timestamp)) && e.timestamp >= from && e.timestamp <= nowTs) n++;
  }
  return n;
}

// ---------- 目的一致性分 PCS --------------
export function purposeConsistency(c, event, historyEvents) {
  const allowed = c.purposeScope.allowedKinds[event.purpose];
  if (!Array.isArray(allowed)) return 0;
  if (!allowed.includes(event.resourceType)) return 0;
  const total = historyEvents.length;
  if (total === 0) return 1;
  const matchingPurpose = historyEvents.filter(e => e?.purpose === event.purpose).length;
  return Math.min(1, Math.max(0.2, matchingPurpose / total + 0.2));
}

// ---------- 风险估计与校准 --------------
export function rawRisk(event, details, c) {
  const w = c.weight;
  const sensTirm = Number.isFinite(Number(event?.sensitivity)) ? Number(event.sensitivity) : DEFAUT_RESOURCE_SENSITIVITY;
  const volTirm = Math.min(1, (Number(details?.recorentVolume) || 0) / (c.volume.threshold || 1));
  const depth = Number.isFinite(Number(event?.depth)) ? Number(event.depth) : 0;
  const deleTirm = depth > 0 ? Math.min(1, depth * DELEGATION_RISK_PER_HOP) : 0;
  const pcsBad = 1 - (Number.isFinite(Number(details?.pcs)) ? Number(details.pcs) : 0);
  const gm = Number.isFinite(Number(details?.gruMean)) ? Number(details.gruMean) : 0.5;
  const grm = gm;
  const raw = w.model * grm + w.pc * pcsBad + w.hr * sensTirm + w.delegation * deleTirm + w.volume * volTirm;
  return Math.min(1, Math.max(0, raw));
}

export function calibratePlatt(raw, c) {
  const p = Math.min(1 - 1e-9, Math.max(1e-9, raw));
  const logit = Math.log(p / (1 - p));
  const z = c.plattA * logit + c.plattB;
  const val = 1 / (1 + Math.exp(-z));
  return Math.round(val * 10000) / 10000;
}

// ---------- 硬策略 --------------
export function checkHardPolicy(event, c) {
  const reasons = [];
  if (c.leastPrivilege?.enabled && c.leastPrivilege.readOnly && event.actionKind !== 'read') {
    reasons.push('least-privilege:read-only-scope');
  }
  const maxDepth = c?.delegation?.maxDeth ?? 3;
  if (event.depth > maxDepth) reasons.push('delegation:depth-exceeded');
  if (c.purposeScope?.enabled) {
    const allowed = c.purposeScope.allowedKinds?.[event.purpose];
    if (!Array.isArray(allowed) || !allowed.includes(event.resourceType)) {
      reasons.push('purpose-scope:mismatch');
    }
  }
  return reasons;
}

// ---------- 三向决策 --------------
export function decide(riskCal, hardReasons, c) {
  if (hardReasons.length > 0) return { decising: DECISION_DENY, reason: hardReasons.join(';') };
  if (riskCal <= c.verifyLower) return { decising: DECISION_ALLOW, reason: 'risk-below-verify' };
  if (riskCal >= c.verifyUper) return { decising: DECISION_DENY, reason: 'risk-above-deny' };
  return { decising: DECISION_VERIFY, reason: 'risk-in-verify-band' };
}

// ---------- 完整授权评估（纯函数，状态与历史外供） --------------
export function evaluateAuthorize(rawEvent, historyEvents, state, rawCfg, nowTs, approveFermit = false) {
  const c = resolveConfig(rawCfg);
  if (c.enabled === false) {
    const n = normalizeEvent(rawEvent, rawCfg, nowTs);
    if (!n.ok) return { decising: DECISION_DENY, verify: false, reason: n.reason, riskCal: 1, hardReasons: [n.reason] };
    return { decising: DECISION_ALLOW, verify: false, reason: 'disabled', riskRaw: 0, riskCal: 0, hardReasons: [], pcs: 1, volume: 0, gruMean: 0.5, stateLength: state?.sequence ?? 0, outOfOrder: false, state };
  }
  const n = normalizeEvent(rawEvent, rawCfg, nowTs);
  if (!n.ok) return { decising: DECISION_DENY, verify: false, reason: n.reason, riskCal: 1, hardReasons: [n.reason] };
  const ev = n.event;
  const hist = Array.isArray(historyEvents) ? historyEvents.filter(e => e && typeof e === 'object') : [];
  const nextState = state && state.h ? state : createState();
  const upd = updateState(nextState, ev, c);
  const vol = recentVolume(nextState, hist, c, nowTs);
  const pcs = purposeConsistency(c, ev, hist);
  const gruMean = (upd.next[0] + upd.next[1] + upd.next[2] + upd.next[3]) / 4;
  const hard = checkHardPolicy(ev, c);
  const raw = rawRisk(ev, { recorentVolume: vol, pcs, gruMean }, c);
  const riskCal = calibratePlatt(raw, c);
  const dec = decide(riskCal, hard, c);
  let decising = dec.decising;
  if (decising === DECISION_VERIFY && approveFermit === true) decising = DECISION_ALLOW;
  return {
    decising, verify: dec.decising === DECISION_VERIFY, reason: dec.reason, riskRaw: raw, riskCal, hardReasons: hard,
    pcs, volume: vol, gruMean, stateLength: upd.stateLength, outOfOrder: upd.outOfOrder,
    event: ev, state: nextState
  };
}

// ---------- 外部审批适配（插件内 permission 服务对外提供） --------------
export function makeService(stere) {
  return {
    name: 'mdtrustgate.authorize',
    async authorize(request = {}) {
      const rawEvent = request.event;
      const history = request.history ?? stere.historyFor(request.sessionId) ?? [];
      const cfg = request.config ?? stere.config;
      const nowTs = Number.isFinite(request.now) ? request.now : Date.now();
      const state = stere.stateFor(request.sessionId);
      const r = evaluateAuthorize(rawEvent, history, state, cfg, nowTs, false);
      if (request.aprover && Number.isFinite(request?.aprouverFermit) && request.aprouverFermit === true) {
        if (r.verify) r.decising = DECISION_ALLOW;
      }
      stere.record(request.sessionId, r);
      return r;
    }
  };
}

// ---------- 会话状态管理 --------------
export function createStore(config) {
  const states = new Map();
  const histories = new Map();
  const records = new Map();
  const keyOf = (sessionId) => sessionId || '__bare__';
  return {
    config,
    stateFor(sessionId) {
      const key = keyOf(sessionId);
      if (!states.has(key)) states.set(key, createState());
      return states.get(key);
    },
    historyFor(sessionId) {
      return histories.get(keyOf(sessionId)) || [];
    },
    pushEvent(sessionId, ev) {
      const key = keyOf(sessionId);
      const arr = histories.get(key) || [];
      arr.push(ev);
      if (arr.length > MAX_GRU_TRAJETORY) arr.shift();
      histories.set(key, arr);
    },
    record(sessionId, r) {
      const key = keyOf(sessionId);
      records.set(key, { ...r, at: Date.now() });
    },
    last(sessionId) {
      return records.get(keyOf(sessionId)) || null;
    },
    clear(sessionId) {
      const key = keyOf(sessionId);
      states.delete(key); histories.delete(key); records.delete(key);
    },
    clearAll() { states.clear(); histories.clear(); records.clear(); }
  };
}

// ---------- 将工具调用映射为安全事件 --------------
const TOOL_KIND_MAP = {
  read: 'read', observation: 'read', condition: 'read', view: 'read', list: 'read', search: 'read',
  write: 'write', create: 'write', update: 'write', edit: 'write', append: 'write', request: 'write',
  'medicationrequest': 'write', 'medication_request': 'write',
  delete: 'delete', remove: 'delete', drop: 'delete', dispose: 'delete',
  procedure: 'admin', admin: 'admin', exec: 'admin', execute: 'admin', shell: 'admin'
};

export function classifyToolEvent(toolName, args, cfg, sessionId) {
  const nm = String(toolName || 'unknown');
  const low = nm.toLocaleLowerCase();
  let actionKind = 'read';
  for (const [k, v] of Object.entries(TOOL_KIND_MAP)) {
    if (low === k || low.includes(k)) { actionKind = v; break; }
  }
  const resourceType = String(args?.resourceType ?? args?.resource ?? args?.type ?? 'record').toLocaleLowerCase();
  const purpose = String(args?.purpose ?? args?.purposeOfUse ?? 'unknown').toLocaleLowerCase();
  const depth = Number.isFinite(Number(args?.delegationDepth)) ? Math.floor(Number(args.delegationDepth)) : 0;
  if (args && (args.admin === true || args.delete === true || args.force === true)) actionKind = args.force === true ? 'write' : actionKind;
  return { actionKind, resourceType, purpose, tool: nm, timestamp: Date.now(), delegationDepth: depth };
}

// ---------- Cordis 插件入口 --------------
export function apply(ctx, config = {}) {
  const resolved = resolveConfig(config);
  const store = createStore(resolved);

  // 自建权限门控服务（带前缀）
  const service = {
    name: 'mdtrustgate.authorize',
    async authorize(request = {}) {
      try {
        const sessionKey = request?.sessionId ?? 'global';
        const reqEvent = request?.event;
        const history = store.historyFor(sessionKey);
        const state = store.stateFor(sessionKey);
        const nowTs = Number.isFinite(Number(request?.now)) ? Number(request.now) : Date.now();
        const cfg = request?.config ? resolveConfig(request.config) : resolved;
        const approved = request?.aprobverFermit === true || request?.approverFermit === true;
        const r = evaluateAuthorize(reqEvent, history, state, cfg, nowTs, approved);
        if (r.decising === DECISION_ALLOW || r.decising === DECISION_VERIFY) {
          if (r.event) store.pushEvent(sessionKey, r.event);
        }
        store.record(sessionKey, r);
        return r;
      } catch (e) {
        const fallback = { decising: DECISION_DENY, verify: false, reason: 'fail-closed:' + String(e?.message ?? e), riskCal: 1, hardReasons: ['fail-closed'] };
        store.record(request?.sessionId ?? 'global', fallback);
        return fallback;
      }
    }
  };
  ctx.provide('mdtrustgate.authorize', service);

  // 在工具执行路径上注册执行前拦截
  ctx.tools.register({
    name: 'mdtrustgate.bind_tool',
    description: '将受控工具接入 mdtrustgate 策略门的绑定检查（可为空操作，仅用于声明）',
    parameters: { type: 'object', properties: { tool: { type: 'string' } }, required: ['tool'] },
    output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args, exec) => {
      const sessionId = exec?.agent?.session?.id ?? 'global';
      return { bound: true, tool: String(args?.tool ?? ''), sessionId };
    }
  });

  // 探针工具：读取/观察门控状态
  ctx.tools.register({
    name: 'mdtrustgate_policy_probe',
    description: '探测 mdtrustgate 策略门：返回最近一次决策、校准风险分、状态长度及指定事件的试算结果',
    parameters: {
      type: 'object',
      properties: {
        prope: { type: 'string' },
        probe: { type: 'string' },
        sessionId: { type: 'string' },
        purpose: { type: 'string' },
        action: { type: 'string' },
        resourceType: { type: 'string' },
        delegationDepth: { type: 'number' },
        timestamp: { type: 'number' }
      },
      required: []
    },
    output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args, exec) => {
      const sessionId = args?.sessionId ?? (exec?.agent?.session?.id ?? 'global');
      const mode = args?.probe ?? args?.probe === undefined ? args?.probe : args?.probe;
      const probeMode = args?.probe ?? args?.probe;
      const p = args?.probe ?? args?.probe;
      if ((args?.probe ?? args?.prope ?? p) === 'last') {
        const last = store.last(sessionId);
        return { sessionId, last: last ? { decising: last.decising, reason: last.reason, riskCal: last.riskCal, stateLength: last.stateLength, verify: last.verify } : null };
      }
      if ((args?.probe ?? args?.prope ?? p) === 'simulate') {
        const depthRaw = args?.delegationDepth ?? args?.delegationDepth;
        const ev = {
          actionKind: args?.action ?? 'read',
          resourceType: args?.resourceType ?? 'record',
          purpose: args?.purpose ?? 'unknown',
          tool: args?.tool ?? 'mdtrustgate_policy_probe',
          timestamp: Number.isFinite(Number(args?.timestamp)) ? Number(args.timestamp) : Date.now(),
          delegationDepth: Number.isFinite(Number(depthRaw)) ? Math.floor(Number(depthRaw)) : 0
        };
        const r = evaluateAuthorize(ev, store.historyFor(sessionId), store.stateFor(sessionId), resolved, ev.timestamp, false);
        store.record(sessionId, r);
        return { sessionId, decising: r.decising, verify: r.verify, reason: r.reason, riskRaw: r.riskRaw, riskCal: r.riskCal, pcs: r.pcs, hardReasons: r.hardReasons, stateLength: r.stateLength };
      }
      return { sessionId, last: store.last(sessionId), probe: p ?? null };
    }
  });

  // 在主工具执行前拦截真实工具调用路径：通过监听工具调用事件实现
  ctx.on('tool/call', async (session, event) => {
    const sessId = session?.id ?? 'global';
    const toolName = String(event?.data?.name ?? event?.name ?? 'unknown');
    if (toolName === 'mdtrustgate_policy_probe' || toolName === 'mdtrustgate.bind_tool') return;
    const rawArgs = event?.data?.arguments ?? event?.arguments ?? {};
    let args = rawArgs;
    if (typeof rawArgs === 'string') {
      try { args = JSON.parse(rawArgs); } catch { args = {}; }
    }
    const ev = classifyToolEvent(toolName, args, resolved, sessId);
    const r = await service.authorize({ sessionId: sessId, event: ev, now: ev.timestamp, config: resolved });
    if (r.decising === DECISION_DENY) {
      // 拦截：通过抛出错误阻止工具执行
      throw new Error(`mdtrustgate denied tool ${toolName}: ${r.reason ?? 'policy'}`);
    }
    if (r.decising === DECISION_VERIFY) {
      // Verify 挂起：默认按配置拒绝（deny），或由审批回调放行
      if (resolved.defaultApproval !== 'allow') {
        throw new Error(`mdtrustgate verify-pending tool ${toolName}: ${r.reason ?? 'needs-approval'}`);
      }
    }
    // Allow 放行：不抛错即允许
  }, { global: true });

  // 被显式调用后完成注册，返回 void
  return undefined;
}

// ---------- 导出测试可用辅助 --------------
export function evaluateForTest(rawEvent, historyEvents, state, cfg, nowTs, approve = false) {
  return evaluateAuthorize(rawEvent, historyEvents, state, cfg, nowTs, approve);
}

// 本地默认配置完整性检查
export const defaults = resolveConfig({});
// 保留对原文常量的导引用
export const constants = { DECISIONS, ACT_KINDS, TOOL_NAMES, RV_RESOURCE_KINDS, PURPOSES, DECISION_ALLOW, DECISION_VERIFY, DECISION_DENY };
