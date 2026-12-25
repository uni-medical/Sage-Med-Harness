// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'orchestration-breaker';
export const inject = ['agents', 'tools'];

/** @typedef {{ threshold: number, enabled: boolean, reinstate?: boolean, sandboxPolicy?: any, config?: any, agents?: any, tools?: any }} Ctxlike */
const DEFAULTS = { threshold: 3, enabled: true };

/** 解析工具名：优先 tool.name，其次 toolName / name / endpoint / 字符串端点。 */
export function toolNameOf(result, fallback = 'unknown') {
  const t = result?.tool ?? result?.toolCall ?? result;
  if (typeof t === 'string') return t;
  const n = t?.name ?? t?.toolName ?? t?.endpoint ?? t?.endpointName ?? result?.toolName ?? result?.name;
  return typeof n === 'string' && n.length > 0 ? n : fallback;
}

/** 判断一次工具结果是否为失败（错误或超时，或带错误标记）。 */
export function isFailure(result) {
  if (result == null) return false;
  const r = result.result ?? result;
  if (r?.isError === true) return true;
  if (r?.error != null) return true;
  const st = r?.status ?? result?.status;
  if (st === 'error' || st === 'failed' || st === 'failure' || st === 'timeout' || st === 'timeout' || st === 'error') return true;
  if (st === 'timeout' || st === 'timeout') return true;
  if (result?.timeout === true || result?.timedOut === true) return true;
  return false;
}

/** 提取工具结果事件中的步骤键与工具名。 */
export function resultKey(event) {
  const p = event?.payload ?? event?.data ?? {};
  const call = p?.toolCall ?? p?.call ?? p;
  const step = String(call?.stepId ?? call?.step ?? p?.stepId ?? p?.step ?? event?.stepId ?? '' );
  const tool = toolNameOf(call, 'unknown');
  return { step: step, tool: tool };
}

/** 判断事件是否表示工具结果（错误结果或工具消息完成）。 */
export function isToolResultEvent(event) {
  const type = event?.type;
  if (type === 'tool/result' || type === 'tool/end' || type === 'tool/endpoint') return true;
  if (typeof type === 'string' && type.includes('tool') && (type.endsWith?.('/result') || type.endsWith?.('/end') || type.includes('result') || type.includes('end'))) return true;
  if (type === 'message' || type === 'message/appended' || type === 'session/message') {
    const m = event?.payload ?? event?.data;
    if (m && (m.role === 'tool' || m.role === 'tool-result')) return true;
  }
  return false;
}

/** 纯状态转换：对一次工具结果更新计数并返回是否熔断及信号。状态形如 { [[session]]: { [[step:tool]]: { count: number, open: boolean } } }。 */
export function auditToolResult(state, sessionId, stepTool, tool, isFail, threshold, enabled = true) {
  const thresholdN = Number.isFinite(threshold) && threshold > 0 ? Math.floor(threshold) : DEFAULTS.threshold;
  const sid = String(sessionId ?? 'default');
  const stepKey = stepTool && stepTool.length > 0 ? stepTool : 'step';
  state[sid] = state[sid] || {};
  const bucket = state[sid];
  const key = stepKey + ':' + tool;
  const cur = bucket[key];
  if (cur && cur.open) {
    return { action: 'halt', signal: 'fallback', count: cur.count, threshold: thresholdN, alreadyOpen: true };
  }
  if (cur && cur.open === false && !isFail) {
    delete bucket[key];
    return { action: 'allow', count: 0, threshold: thresholdN };
  }
  const nextCount = cur && cur.count > 0 ? cur.count : 0;
  if (!isFail) {
    if (cur) delete bucket[key];
    return { action: 'allow', count: 0, threshold: thresholdN };
  }
  const count = nextCount + 1;
  if (enabled && count >= thresholdN) {
    bucket[key] = { count: count, open: true };
    return { action: 'halt', signal: 'fallback', count: count, threshold: thresholdN, alreadyOpen: false };
  }
  bucket[key] = { count: count, open: false };
  return { action: 'allow', count: count, threshold: thresholdN };
}

/** 读取策略配置：显式 config > ctx.sandboxPolicy.plugins > ctx.config > 默认。 */
export function resolveConfig(ctx, config = {}) {
  const fromApply = config && typeof config === 'object' ? config : {};
  // Cordis Context 没有可读的 config 属性，缺少 inject 时访问会抛错；解析配置只读固定策略与显式入参。
  const fromCtx = {};
  let fromPolicy = {};
  try {
    const p = ctx?.sandboxPolicy ?? ctx?.reflect?.get?.('sandboxPolicy');
    const own = p?.plugins?.[name] ?? p?.[name];
    if (own && typeof own === 'object') fromPolicy = own;
  } catch (_) { fromPolicy = {}; }
  const merged = { ...DEFAULTS };
  for (const src of [fromApply, fromCtx, fromPolicy]) {
    if (!src || typeof src !== 'object') continue;
    if (src.threshold != null) merged.threshold = src.threshold;
    if (src.enabled != null) merged.enabled = Boolean(src.enabled);
  }
  const t = Number(merged.threshold);
  merged.threshold = Number.isFinite(t) && t > 0 ? Math.floor(t) : DEFAULTS.threshold;
  merged.enabled = merged.enabled !== false;
  return merged;
}

/** 插件 apply：登记会话事件监听与可读服务/工具。 */
export async function apply(ctx, config = {}) {
  const cfg = resolveConfig(ctx, config);
  /** @type {Record<string, Record<string, { count: number, open: boolean }>>} */
  const state = {};
  let seq = 0;
  const cfgOf = () => resolveConfig(ctx, config);

  const onToolEvent = (session, event) => {
    if (!session || !event) return;
    if (event.type === 'turn/end' || event.type === 'session/end') {
      delete state[String(session.id)];
      return;
    }
    if (!isToolResultEvent(event)) return;
    const r = event.payload ?? event.data ?? event;
    const key = resultKey(event);
    const fail = isFailure(r);
    const c = cfgOf();
    seq += 1;
    const res = auditToolResult(state, session.id, key.step, key.tool, fail, c.threshold, c.enabled);
    if (res.action === 'halt' && !res.alreadyOpen) {
      const target = session?.agent ?? ctx?.agents?.get?.(session.id);
      try {
        if (target?.cancel) target.cancel();
        else if (typeof session?.cancel === 'function') session.cancel();
      } catch (_) { /* 宿主无取消能力时仅记录信号 */ }
    }
  };

  ctx.on('session/event', onToolEvent, { global: true });
  ctx.on('session/end', (session) => {
    try {
      if (typeof session?.id === 'string') delete state[session.id];
    } catch (_) {}
  }, { global: true });

  const service = {
    name: name,
    status(sessionId) {
      const sid = String(sessionId ?? 'default');
      const b = state[sid] ?? {};
      const keys = Object.keys(b);
      const events = keys.map((k) => ({ key: k, count: b[k].count, open: b[k].open }));
      return { sessionId: sid, threshold: cfgOf().threshold, enabled: cfgOf().enabled, events: events, halted: events.some((e) => e.open) };
    },
    snapshot() {
      const out = {};
      for (const sid of Object.keys(state)) {
        const b = state[sid];
        out[sid] = Object.keys(b).map((k) => ({ key: k, count: b[k].count, open: b[k].open }));
      }
      return { config: cfgOf(), state: out, seq: seq };
    },
    config: cfgOf,
    observe(sessionId, stepTool, tool, isFail) {
      const c = cfgOf();
      seq += 1;
      return auditToolResult(state, sessionId, stepTool, tool, isFail, c.threshold, c.enabled);
    }
  };
  ctx.provide('orchestrationBreaker', service);

  ctx.effect(() => {
    if (typeof ctx.agents?.registerBreaker === 'function') ctx.agents.registerBreaker(service);
    return () => {
      try { for (const sid of Object.keys(state)) delete state[sid]; } catch (_) {}
    };
  });

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register({
      name: 'orchestration-breaker-status',
      description: '只读查询熔断器状态：给定会话 ID 返回当前配置与各步骤工具连续失败计数及是否已熔断。',
      parameters: {
        type: 'object',
        properties: { sessionId: { type: 'string', description: '会话 ID（缺省为 default）' } },
        required: []
      },
      output: {
        schema: {},
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }]
      },
      execute: async (args) => {
        const sid = typeof args?.sessionId === 'string' && args.sessionId.length > 0 ? args.sessionId : 'default';
        return service.status(sid);
      }
    });
  }
}

export default { name, inject, apply, toolNameOf, isFailure, resultKey, isToolResultEvent, auditToolResult, resolveConfig };
