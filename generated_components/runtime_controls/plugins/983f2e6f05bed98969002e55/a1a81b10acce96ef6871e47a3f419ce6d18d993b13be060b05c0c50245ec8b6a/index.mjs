// LOCKED: false
export const name = 'invalid-decision-fallback';
export const inject = ['tools'];

export const validActions = Object.freeze(['uf', 'ua', 'ur', 'us', 'ufinal']);
export const fallbackActions = Object.freeze([
  'continue-validation',
  'select-best-candidate',
  'finalize-current-report'
]);

const ISOLATED_SESSION = '__isolated__';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function parseDecisionJson(input) {
  let value = input;
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input);
    } catch {
      return { ok: false, malformed: true, invalidAction: false, reason: 'malformed-json', action: null };
    }
  }
  if (!isPlainObject(value)) {
    return { ok: false, malformed: true, invalidAction: false, reason: 'malformed-json', action: null };
  }
  const action = value.action;
  if (typeof action !== 'string' || !validActions.includes(action)) {
    return {
      ok: false,
      malformed: false,
      invalidAction: true,
      reason: 'invalid-action',
      action: typeof action === 'string' ? action : null
    };
  }
  return { ok: true, malformed: false, invalidAction: false, reason: null, action, decision: value };
}

function readStateValue(state, path) {
  if (typeof path !== 'string' || path.length === 0) {
    return { found: false, value: undefined };
  }
  const parts = path.split('.');
  let current = state;
  for (const part of parts) {
    if (!isPlainObject(current) || !Object.keys(current).includes(part)) {
      return { found: false, value: undefined };
    }
    current = current[part];
  }
  return { found: true, value: current };
}

function isEmptyValue(value) {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string' || Array.isArray(value)) return value.length === 0;
  if (isPlainObject(value)) return Object.keys(value).length === 0;
  return false;
}

function matchStateMatcher(found, value, matcher) {
  if (!isPlainObject(matcher)) {
    return found && value === matcher;
  }
  const op = matcher.op;
  if (op === 'exists') return found && value !== undefined && value !== null;
  if (op === 'missing') return !found || value === undefined || value === null;
  if (op === 'nonEmpty') return found && !isEmptyValue(value);
  if (op === 'empty') return !found || isEmptyValue(value);
  if (op === 'eq') return found && value === matcher.value;
  if (op === 'neq') return !found || value !== matcher.value;
  if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
    if (!found || !isFiniteNumber(value) || !isFiniteNumber(matcher.value)) return false;
    if (op === 'gt') return value > matcher.value;
    if (op === 'gte') return value >= matcher.value;
    if (op === 'lt') return value < matcher.value;
    return value <= matcher.value;
  }
  return false;
}

export function resolveFallback(state, options = {}) {
  const sourceState = isPlainObject(state) ? state : {};
  const cfg = isPlainObject(options) ? options : {};
  if (cfg.fallbackRules !== undefined) {
    if (!Array.isArray(cfg.fallbackRules) || cfg.fallbackRules.length === 0) {
      return { ok: false, gap: 'fallbackRules' };
    }
    for (let index = 0; index < cfg.fallbackRules.length; index += 1) {
      const rule = cfg.fallbackRules[index];
      if (!isPlainObject(rule) || !fallbackActions.includes(rule.fallback)) {
        return { ok: false, gap: 'fallbackRules' };
      }
      const conditions = rule.when;
      if (conditions !== undefined) {
        if (!isPlainObject(conditions)) {
          return { ok: false, gap: 'fallbackRules' };
        }
        let allMatch = true;
        const paths = Object.keys(conditions);
        for (const path of paths) {
          const read = readStateValue(sourceState, path);
          if (!matchStateMatcher(read.found, read.value, conditions[path])) {
            allMatch = false;
            break;
          }
        }
        if (!allMatch) continue;
      }
      return { ok: true, fallback: rule.fallback, matchedRuleIndex: index };
    }
    return { ok: false, gap: 'fallbackRules.no-match' };
  }
  if (cfg.fallback !== undefined) {
    if (!fallbackActions.includes(cfg.fallback)) {
      return { ok: false, gap: 'fallback' };
    }
    return { ok: true, fallback: cfg.fallback, matchedRuleIndex: -1 };
  }
  return { ok: false, gap: 'fallbackRules/fallback' };
}

export function checkBudget(state, action, policy) {
  if (!isPlainObject(policy)) {
    return { ok: false, violation: false, violations: [], gap: 'budgetPolicy' };
  }
  const limits = {};
  let checkCount = 0;
  if (policy.maxToolCalls !== undefined) {
    if (!Number.isInteger(policy.maxToolCalls) || policy.maxToolCalls < 0) {
      return { ok: false, violation: false, violations: [], gap: 'budgetPolicy.maxToolCalls' };
    }
    limits.maxToolCalls = policy.maxToolCalls;
    checkCount += 1;
  }
  if (policy.maxRevisionRounds !== undefined) {
    if (!Number.isInteger(policy.maxRevisionRounds) || policy.maxRevisionRounds < 0) {
      return { ok: false, violation: false, violations: [], gap: 'budgetPolicy.maxRevisionRounds' };
    }
    limits.maxRevisionRounds = policy.maxRevisionRounds;
    checkCount += 1;
  }
  if (policy.minRemainingBudget !== undefined) {
    if (!isFiniteNumber(policy.minRemainingBudget) || policy.minRemainingBudget < 0) {
      return { ok: false, violation: false, violations: [], gap: 'budgetPolicy.minRemainingBudget' };
    }
    limits.minRemainingBudget = policy.minRemainingBudget;
    checkCount += 1;
  }
  if (policy.actionCosts !== undefined) {
    if (!isPlainObject(policy.actionCosts)) {
      return { ok: false, violation: false, violations: [], gap: 'budgetPolicy.actionCosts' };
    }
    const keys = Object.keys(policy.actionCosts);
    if (keys.length === 0) {
      return { ok: false, violation: false, violations: [], gap: 'budgetPolicy.actionCosts' };
    }
    const costs = {};
    for (const actionName of keys) {
      if (!validActions.includes(actionName)) {
        return { ok: false, violation: false, violations: [], gap: 'budgetPolicy.actionCosts' };
      }
      const cost = policy.actionCosts[actionName];
      if (!isFiniteNumber(cost) || cost < 0) {
        return { ok: false, violation: false, violations: [], gap: 'budgetPolicy.actionCosts' };
      }
      costs[actionName] = cost;
    }
    limits.actionCosts = costs;
    checkCount += 1;
  }
  if (checkCount === 0) {
    return { ok: false, violation: false, violations: [], gap: 'budgetPolicy' };
  }
  const sourceState = isPlainObject(state) ? state : {};
  const violations = [];
  if (limits.maxToolCalls !== undefined) {
    if (!isFiniteNumber(sourceState.nt) || sourceState.nt < 0) {
      return { ok: false, violation: false, violations: [], gap: 'state.nt' };
    }
    if (sourceState.nt >= limits.maxToolCalls) violations.push('maxToolCalls');
  }
  if (limits.maxRevisionRounds !== undefined && action === 'ur') {
    if (!isFiniteNumber(sourceState.rt) || sourceState.rt < 0) {
      return { ok: false, violation: false, violations: [], gap: 'state.rt' };
    }
    if (sourceState.rt >= limits.maxRevisionRounds) violations.push('maxRevisionRounds');
  }
  if (limits.minRemainingBudget !== undefined) {
    if (!isFiniteNumber(sourceState.bt)) {
      return { ok: false, violation: false, violations: [], gap: 'state.bt' };
    }
    if (sourceState.bt < limits.minRemainingBudget) violations.push('minRemainingBudget');
  }
  if (limits.actionCosts !== undefined) {
    const cost = limits.actionCosts[action];
    if (cost !== undefined) {
      if (!isFiniteNumber(sourceState.bt)) {
        return { ok: false, violation: false, violations: [], gap: 'state.bt' };
      }
      if (sourceState.bt < cost) violations.push('actionCosts');
    }
  }
  return { ok: true, violation: violations.length > 0, violations, gap: null };
}

export function gateDecision(request) {
  const req = isPlainObject(request) ? request : {};
  const enabled = req.enabled !== false;
  if (!enabled) {
    return {
      enabled: false,
      gate: 'disabled',
      allowDecision: true,
      action: null,
      fallback: null,
      reason: null,
      fallbackReason: null,
      configGaps: []
    };
  }
  const state = isPlainObject(req.state) ? req.state : {};
  const dec = parseDecisionJson(req.decision);
  const action = dec.action;
  let reason = dec.ok ? null : dec.reason;
  if (dec.ok) {
    const budger = checkBudget(state, action, req.budgetPolicy);
    if (!budger.ok) {
      return {
        enabled: true,
        gate: 'blocked',
        allowDecision: false,
        action,
        fallback: null,
        reason: 'budget-policy-gap',
        fallbackReason: null,
        configGaps: [budger.gap]
      };
    }
    if (budger.violation) reason = 'budget-violation';
  }
  if (reason === null) {
    return {
      enabled: true,
      gate: 'allowed',
      allowDecision: true,
      action,
      fallback: null,
      reason: null,
      fallbackReason: null,
      configGaps: []
    };
  }
  const fallback = resolveFallback(state, {
    fallbackRules: req.fallbackRules,
    fallback: req.fallback
  });
  if (!fallback.ok) {
    return {
      enabled: true,
      gate: 'blocked',
      allowDecision: false,
      action,
      fallback: null,
      reason,
      fallbackReason: null,
      configGaps: [fallback.gap]
    };
  }
  return {
    enabled: true,
    gate: 'fallback',
    allowDecision: false,
    action,
    fallback: fallback.fallback,
    reason,
    fallbackReason: fallback.matchedRuleIndex >= 0 ? 'rule' : 'explicit',
    configGaps: []
  };
}

export function apply(ctx, config = {}) {
  const cfg = isPlainObject(config) ? config : {};
  const enabled = cfg.enabled !== false;
  const configFallback = cfg.fallback;
  const configFallbackRules = cfg.fallbackRules;
  const configBudgetPolicy = cfg.budgetPolicy;
  const sessionTraces = new Map();

  ctx.tools.register({
    name: 'invalid-decision-fallback-gate',
    description: '执行前门控：校验编排决策 JSON、动作空间与宿主显式预算策略；非法时按宿主显式分支规则转交保守回退，合法放行。',
    parameters: {
      type: 'object',
      properties: {
        decision: {
          description: '编排器决策对象或 JSON 字符串（含 action；可含 reasoning/certainty）。'
        },
        state: {
          type: 'object',
          description: '共享状态（如 yt, Ft, At, rhoF, rhoA, Ct, nt, rt, bt）。'
        },
        fallback: {
          type: 'string',
          description: '显式回退动作之一：continue-validation | select-best-candidate | finalize-current-report。'
        },
        fallbackRules: {
          type: 'array',
          description: '显式回退分支规则数组；首条 when 全满足的规则生效。'
        },
        budgetPolicy: {
          type: 'object',
          description: '显式预算策略：maxToolCalls/maxRevisionRounds/minRemainingBudget/actionCosts。'
        }
      },
      required: ['decision', 'state']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const input = args && typeof args === 'object' ? args : {};
      const result = gateDecision({
        enabled,
        decision: input.decision,
        state: input.state,
        fallback: input.fallback !== undefined ? input.fallback : configFallback,
        fallbackRules: input.fallbackRules !== undefined ? input.fallbackRules : configFallbackRules,
        budgetPolicy: input.budgetPolicy !== undefined ? input.budgetPolicy : configBudgetPolicy
      });
      const sessionId = exec?.agent?.session?.id ?? ISOLATED_SESSION;
      sessionTraces.set(sessionId, { gate: result.gate, fallback: result.fallback, reason: result.reason });
      return result;
    }
  });

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'turn/end') {
      const sessionId = session?.id;
      if (sessionId !== undefined && sessionId !== null) {
        sessionTraces.delete(sessionId);
      }
    }
  }, { global: true });

  ctx.effect(() => () => {
    sessionTraces.clear();
  });
}