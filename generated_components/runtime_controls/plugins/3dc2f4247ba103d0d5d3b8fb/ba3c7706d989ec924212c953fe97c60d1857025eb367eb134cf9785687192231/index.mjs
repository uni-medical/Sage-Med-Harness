// LOCKED: false
export const name = 'pre-sim-hard-target-gate';
export const inject = ['tools'];
export const statusServiceName = 'preSimHardTargetGateStatus';

const EPSILON = 1e-9;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function rejectedDecision(reason, extra = {}) {
  return {
    intercepted: true,
    allowed: false,
    reason,
    candidateId: null,
    controlledVariable: null,
    changePct: null,
    targetPct: null,
    tolerancePct: null,
    ...extra,
  };
}

export function evaluateHardTarget(input = {}) {
  if (!isPlainObject(input)) {
    return { ok: false, reason: '硬性目标判定需要对象输入' };
  }
  const { baselineValue, candidateValue, targetPct, tolerancePct } = input;
  if (!isFiniteNumber(baselineValue) || baselineValue <= 0) {
    return { ok: false, reason: '基线方案受控变量值必须为大于 0 的有限数' };
  }
  if (!isFiniteNumber(candidateValue)) {
    return { ok: false, reason: '候选方案受控变量值必须为有限数' };
  }
  if (!isFiniteNumber(targetPct)) {
    return { ok: false, reason: '硬性修改目标的 targetPct 必须为有限数' };
  }
  if (!isFiniteNumber(tolerancePct) || tolerancePct < 0) {
    return { ok: false, reason: '硬性修改目标的 tolerancePct 必须为非负有限数' };
  }
  const changePct = ((candidateValue - baselineValue) / baselineValue) * 100;
  const gap = Math.abs(changePct - targetPct);
  if (gap <= tolerancePct + EPSILON) {
    return { ok: true, reason: null, changePct, targetPct, tolerancePct };
  }
  return {
    ok: false,
    reason: '硬性修改目标未满足：相对基线改动 ' + changePct + '% 不在 ' + targetPct + '% ± ' + tolerancePct + ' 个百分点内',
    changePct,
    targetPct,
    tolerancePct,
  };
}

function parseToolArguments(rawArguments) {
  if (isPlainObject(rawArguments)) {
    return { ok: true, value: rawArguments };
  }
  if (typeof rawArguments === 'string') {
    try {
      const value = JSON.parse(rawArguments);
      if (isPlainObject(value)) {
        return { ok: true, value };
      }
      return { ok: false, reason: '参数 JSON 不是对象' };
    } catch (_error) {
      return { ok: false, reason: '参数不是合法 JSON' };
    }
  }
  return { ok: false, reason: '参数不是对象或 JSON 字符串' };
}

export function evaluatePreSimArgs(args) {
  if (!isPlainObject(args)) {
    return rejectedDecision('工具参数不是对象，无法核对硬性修改目标');
  }
  const candidateId = typeof args.candidateId === 'string' ? args.candidateId : null;
  const controlledVariable = args.controlledVariable;
  if (typeof controlledVariable !== 'string' || controlledVariable.length === 0) {
    return rejectedDecision('缺少受控变量名 controlledVariable', { candidateId });
  }
  const candidatePlan = args.candidatePlan;
  const baselinePlan = args.baselinePlan;
  const hardTarget = args.hardTarget;
  if (!isPlainObject(candidatePlan) || !isPlainObject(baselinePlan) || !isPlainObject(hardTarget)) {
    return rejectedDecision('缺少 candidatePlan、baselinePlan 或 hardTarget', { candidateId, controlledVariable });
  }
  if (!hasOwn(candidatePlan, controlledVariable) || !hasOwn(baselinePlan, controlledVariable)) {
    return rejectedDecision('候选方案或基线方案缺少受控变量值', { candidateId, controlledVariable });
  }
  const targetPct = hardTarget.targetPct;
  const tolerancePct = hardTarget.tolerancePct;
  const ev = evaluateHardTarget({
    baselineValue: baselinePlan[controlledVariable],
    candidateValue: candidatePlan[controlledVariable],
    targetPct,
    tolerancePct,
  });
  if (!ev.ok) {
    return rejectedDecision(ev.reason, {
      candidateId,
      controlledVariable,
      changePct: typeof ev.changePct === 'number' ? ev.changePct : null,
      targetPct: isFiniteNumber(targetPct) ? targetPct : null,
      tolerancePct: isFiniteNumber(tolerancePct) ? tolerancePct : null,
    });
  }
  return {
    intercepted: true,
    allowed: true,
    reason: null,
    candidateId,
    controlledVariable,
    changePct: ev.changePct,
    targetPct: ev.targetPct,
    tolerancePct: ev.tolerancePct,
  };
}

function simToolNameSet(config) {
  const raw = isPlainObject(config) ? config.simToolNames : undefined;
  const list = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
  const names = new Set();
  for (const item of list) {
    if (typeof item === 'string' && item.length > 0) {
      names.add(item);
    }
  }
  return names;
}

function hasGateEnvelope(args) {
  return isPlainObject(args) &&
    hasOwn(args, 'controlledVariable') &&
    hasOwn(args, 'candidatePlan') &&
    hasOwn(args, 'baselinePlan') &&
    hasOwn(args, 'hardTarget');
}

export function gatePreSimCall(toolName, rawArguments, config = {}) {
  const names = simToolNameSet(config);
  const nameMatches = typeof toolName === 'string' && names.has(toolName);
  const parsed = parseToolArguments(rawArguments);
  if (!parsed.ok) {
    if (nameMatches) {
      return rejectedDecision('无法解析前向仿真调用参数：' + parsed.reason);
    }
    return { intercepted: false, allowed: true };
  }
  const args = parsed.value;
  if (!nameMatches && !hasGateEnvelope(args)) {
    return { intercepted: false, allowed: true };
  }
  return evaluatePreSimArgs(args);
}

function sessionKey(sessionId) {
  return sessionId === undefined || sessionId === null || sessionId === '' ? '__no_session__' : String(sessionId);
}

export function apply(ctx, config = {}) {
  const lastBySession = new Map();
  const dispose = ctx.tools.guard((exec) => {
    const decision = gatePreSimCall(exec?.name, exec?.arguments, config);
    if (!decision.intercepted) {
      return undefined;
    }
    const sessionId = exec?.agent?.session?.id ?? exec?.session?.id ?? null;
    const key = sessionKey(sessionId);
    lastBySession.set(key, {
      allowed: decision.allowed,
      reason: decision.reason ?? null,
      candidateId: decision.candidateId ?? null,
      controlledVariable: decision.controlledVariable ?? null,
      changePct: decision.changePct ?? null,
      targetPct: decision.targetPct ?? null,
      tolerancePct: decision.tolerancePct ?? null,
    });
    if (decision.allowed) {
      return undefined;
    }
    return decision.reason ?? '硬性修改目标预检未通过';
  });
  ctx.provide(statusServiceName, {
    getLastPrecheck(sessionId = null) {
      const status = lastBySession.get(sessionKey(sessionId));
      return status ? { ...status } : null;
    },
  });
  ctx.effect(() => () => {
    if (typeof dispose === 'function') {
      dispose();
    }
    lastBySession.clear();
  });
}
