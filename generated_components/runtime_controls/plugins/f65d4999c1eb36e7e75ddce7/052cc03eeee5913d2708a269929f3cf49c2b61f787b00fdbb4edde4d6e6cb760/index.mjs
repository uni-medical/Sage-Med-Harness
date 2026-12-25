// LOCKED: false
export const name = 'harness-evaluation-feedback';
export const inject = ['systemPrompt', 'tools'];

export const CHECK_PREFIX = 'evalFeedback';
const TRIGGER_TYPES = new Set(['step/complete', 'step/output', 'step/end', 'tool/result']);

/** 归一化单个期望文件项 */
export function normalizeExpectation(exp) {
  return {
    file: exp?.file ?? '',
    nonEmpty: exp?.nonEmpty !== false,
    format: exp?.format ?? null,
    naming: exp?.naming ?? null,
  };
}

/** 纯规则：对实际输出集合逐项核对计划期望。
 *  输入 actual = [{ name, size?, format? }, ...] 或 { files: [...] }；
 *  返回 { ok, failures: [{ kind, file, detail }] }。
 *  检查顺序与原文一致：存在性 -> 非空 -> 命名 -> 格式。
 */
export function evaluateOutputs(expectations = [], actual = []) {
  const list = Array.isArray(actual) ? actual : (actual?.files ?? []);
  const byName = new Map();
  for (const item of list) if (item?.name) byName.set(String(item.name), item);
  const failures = [];
  for (const raw of expectations) {
    const exp = normalizeExpectation(raw);
    if (!exp.file) continue;
    const hit = byName.get(exp.file);
    if (!hit) {
      failures.push({ kind: 'missing', file: exp.file, detail: 'output file not found in designated folder' });
      continue;
    }
    const size = Number(hit.size ?? 0);
    if (exp.nonEmpty && !(size > 0)) {
      failures.push({ kind: 'empty', file: exp.file, detail: 'output file is empty' });
      continue;
    }
    if (exp.naming && !String(hit.name).startsWith(String(exp.naming))) {
      failures.push({ kind: 'naming', file: exp.file, detail: 'file name does not match naming convention ' + exp.naming });
      continue;
    }
    if (exp.format && hit.format && String(hit.format) !== String(exp.format)) {
      failures.push({ kind: 'format', file: exp.file, detail: 'format ' + hit.format + ' differs from expected ' + exp.format });
      continue;
    }
  }
  return { ok: failures.length === 0, failures };
}

/** 纯规则：依据校验结果生成后续计划调整建议（仅生成建议，不修改宿主计划）。
 *  返回 { needAdjust: boolean, adjustments: [...], reason }
 */
export function derivePlanAdjustment(stepId, checkResult) {
  if (!checkResult || checkResult.ok) {
    return { needAdjust: false, adjustments: [], reason: 'step output matches plan expectations' };
  }
  const adjustments = [];
  for (const f of checkResult.failures ?? []) {
    if (f.kind === 'missing' || f.kind === 'empty') {
      adjustments.push({ stepId, action: 'hold-downstream', file: f.file, note: 'downstream step must wait until ' + f.file + ' is produced' });
    } else if (f.kind === 'naming' || f.kind === 'format') {
      adjustments.push({ stepId, action: 'remap-downstream', file: f.file, note: 'downstream consumer must use corrected name/format' });
    }
  }
  return { needAdjust: adjustments.length > 0, adjustments, reason: 'deviation detected, downstream compatibility adjustment required' };
}

/** 纯规则：将一次校验结果记入会话状态，返回新状态（不可变）。 */
export function recordCheckResult(state, stepId, checkResult) {
  const next = {
    steps: { ...(state?.steps ?? {}), [stepId]: { ok: Boolean(checkResult?.ok), failCount: (checkResult?.failures ?? []).length, at: Date.now() } },
    devations: [ ...(state?.devations ?? []), ...(checkResult?.ok ? [] : [{ stepId, failCount: (checkResult?.failures ?? []).length }]) ],
    corrected: state?.corrected ?? 0,
  };
  return next;
}

/** 纯规则：汇总会话级状态，供只读服务返回。 */
export function summarizeCheckState(state) {
  const steps = state?.steps ?? {};
  const keys = Object.keys(steps);
  const okCount = keys.filter(k => steps[k]?.ok).length;
  return {
    totalSteps: keys.length,
    passed: okCount,
    failed: keys.length - okCount,
    devations: (state?.devations ?? []).length,
    lastStep: keys.length ? keys[keys.length - 1] : null,
  };
}

const sessions = new Map();
const toolCalls = new Map();
// 会话级状态按 session id 隔离
let serviceRef = null;

function stateOf(sessionId) {
  let s = sessions.get(sessionId);
  if (!s) { s = { steps: {}, devations: [], corrected: 0, pending: [] }; sessions.set(sessionId, s); }
  return s;
}

export function apply(ctx, config = {}) {
  if (!ctx?.tools) return;
  const expectBySession = config?.expectationsBySession ?? {};
  const defaultExpect = config?.expectations ?? [];
  const triggerTypes = config?.triggerTypes ?? [...TRIGGER_TYPES];
  const triggerSet = new Set(triggerTypes);

  const service = {
    evaluate(sessionId, stepId, actual) {
      const s = stateOf(sessionId);
      const exps = expectBySession[sessionId] ?? defaultExpect;
      const res = evaluateOutputs(exps, actual);
      const next = recordCheckResult(s, stepId ?? 'unknown', res);
      sessions.set(sessionId, next);
      if (!res.ok) {
        serviceRef?.state?.(sessionId, next);
      }
      return { ...res, adjust: derivePlanAdjustment(stepId ?? 'unknown', res) };
    },
    read(sessionId) {
      return summarizeCheckState(sessions.get(sessionId));
    },
    state(sessionId) {
      return sessions.get(sessionId) ?? null;
    },
    lastCheck(sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return null;
      const stepIds = Object.keys(s.steps);
      const last = stepIds.length ? stepIds[stepIds.length - 1] : null;
      return last ? { stepId: last, ...s.steps[last] } : null;
    },
  };
  serviceRef = service;
  ctx.provide('evalFeedback', service);

  let contextText = '没有检查记录。';
  ctx.effect(() => ctx.systemPrompt.context({
    name: CHECK_PREFIX + '-context',
    order: 900,
    text: () => {
      return contextText;
    },
  }));

  ctx.on('session/event', (session, event) => {
    try {
      if (!event || !triggerSet.has(event.type)) return;
      const sid = String(session?.id ?? session ?? 'global');
      const s = stateOf(sid);
      if (event.type === 'tool/call') {
        const cid = event.data?.callId;
        if (cid) toolCalls.set(sid + ':' + cid, event.data?.name);
        return;
      }
      if (event.type === 'tool/result') {
        const cid = event.data?.toolCallId;
        const tname = cid ? toolCalls.get(sid + ':' + cid) : null;
        s.pending.push({ tool: tname ?? event.data?.name ?? 'unknown', isError: Boolean(event.data?.isError), content: event.data?.content });
        return;
      }
      const stepId = event.data?.stepId ?? event.stepId ?? ('step-' + Date.now());
      void 0;
      const exps = expectBySession[sid] ?? defaultExpect;
      const actual = event.data?.outputs ?? event.data?.files ?? [];
      if (!exps.length) return;
      const res = evaluateOutputs(exps, actual);
      const next = recordCheckResult(s, stepId, res);
      sessions.set(sid, next);
      const adjust = derivePlanAdjustment(stepId, res);
      if (!res.ok) {
        contextText = '[评价反馈] 步骤 ' + stepId + ' 校验失败：' + res.failures.map(f => f.kind + ':' + f.file).join(', ') + '；需要修正后再进入下一步。';
      } else {
        contextText = '[评价反馈] 步骤 ' + stepId + ' 校验通过。';
      }
      if (adjust.needAdjust) {
        s.lastAdjust = adjust;
      }
      ctx.emit?.('evalFeedback/check', { sessionId: sid, stepId, ok: res.ok, adjust });
    } catch (err) { /* 评价失败不应崩溃宿主 */ }
  }, { global: true });

  ctx.tools.register({
    name: 'evalFeedbackCheck',
    description: '对给定输出文件按当前会话计划预期做存在性、非空、命名与格式校验，并返回偏差与计划调整建议。',
    parameters: {
      type: 'object',
      properties: {
        stepId: { type: 'string', description: '步骤标识' },
        outputs: { type: 'array', description: '实际输出文件列表', items: { type: 'object' } },
      },
      required: ['outputs'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      if (!args || typeof args !== 'object' || !Array.isArray(args.outputs) && !Array.isArray(args.outputs /* 兼容 */) ? false : false) {
      }
      const hasOutputs = Array.isArray(args.outputs);
      if (!hasOutputs && typeof args.outputs === 'string') {
        // 字符串形态的 outputs：按 JSON 解析后必须为数组
        let parsed; try { parsed = JSON.parse(args.outputs); } catch (err) { throw new Error('outputs 参数不是合法 JSON: ' + err?.message); }
        if (!Array.isArray(parsed)) throw new Error('outputs 参数解析后必须为数组');
      } else if (!hasOutputs) {
        throw new Error('缺必填字段 outputs（须为数组）');
      }
      const sid = String(exec?.agent?.session?.id ?? 'default');
      const exps = expectBySession[sid] ?? defaultExpect;
      const rawOutputs = args.outputs ?? [];
      let outputs = rawOutputs;
      if (typeof rawOutputs === 'string') {
        try { outputs = JSON.parse(rawOutputs); } catch (err) { outputs = []; }
      }
      const res = evaluateOutputs(exps, outputs);
      return {
        ...res,
        adjust: derivePlanAdjustment(args.stepId ?? 'unknown', res),
      };
    },
  });

  ctx.effect(() => () => {
    sessions.clear();
    toolCalls.clear();
  });
}
