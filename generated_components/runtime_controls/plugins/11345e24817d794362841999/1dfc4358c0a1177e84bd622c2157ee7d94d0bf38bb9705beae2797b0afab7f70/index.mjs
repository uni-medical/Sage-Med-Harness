// LOCKED: false
export const name = 'phi-pii-masking';
export const inject = ['systemPrompt', 'tools'];

const DEFAULT_SESSION = '__default__';

function sessionIdOf(value) {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value !== null && typeof value === 'object') {
    const direct = value.id ?? value.sessionId;
    if (typeof direct === 'string' && direct.length > 0) return direct;
  }
  return null;
}

export function sessionKeyFor(source) {
  if (source === null || source === undefined) return DEFAULT_SESSION;
  const fromSession = sessionIdOf(source.session);
  if (fromSession !== null) return fromSession;
  const fromSessionId = sessionIdOf(source.sessionId);
  if (fromSessionId !== null) return fromSessionId;
  const fromAgent = sessionIdOf(source.agent?.session);
  if (fromAgent !== null) return fromAgent;
  if (source.session !== undefined || source.sessionId !== undefined || source.agent?.session !== undefined) return null;
  return DEFAULT_SESSION;
}

export function maskContext(data, rules, options = {}) {
  if (typeof data !== 'string') {
    return { ok: false, reason: 'invalid-context-data', expected: 'string' };
  }
  const masking = options?.masking !== false;
  const ruleCount = Array.isArray(rules) ? rules.length : 0;
  if (!masking) {
    return {
      ok: true,
      maskedText: data,
      log: {
        masking: false,
        applied: false,
        ruleCount,
        matchesByRule: [],
        totalMatches: 0,
        changed: false,
        localOnly: true,
      },
    };
  }
  if (!Array.isArray(rules) || rules.length === 0) {
    return { ok: false, reason: 'missing-masking-rules', missing: ['rules'] };
  }
  let working = data;
  let changed = false;
  let totalMatches = 0;
  const matchesByRule = [];
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) {
      return { ok: false, reason: 'invalid-masking-rule', index: i, problem: 'rule must be an object' };
    }
    if (rule.name !== undefined && typeof rule.name !== 'string') {
      return { ok: false, reason: 'invalid-masking-rule', index: i, problem: 'name must be a string' };
    }
    if (typeof rule.pattern !== 'string' || rule.pattern.length === 0) {
      return { ok: false, reason: 'invalid-masking-rule', index: i, problem: 'pattern must be a non-empty string' };
    }
    if (typeof rule.replacement !== 'string') {
      return { ok: false, reason: 'invalid-masking-rule', index: i, problem: 'replacement must be a string' };
    }
    const givenFlags = rule.flags === undefined ? '' : rule.flags;
    if (typeof givenFlags !== 'string' || /[^gimsu]/.test(givenFlags)) {
      return { ok: false, reason: 'invalid-masking-rule', index: i, problem: 'flags may only contain g, i, m, s, u' };
    }
    const flags = givenFlags.includes('g') ? givenFlags : `${givenFlags}g`;
    let pattern;
    try {
      pattern = new RegExp(rule.pattern, flags);
    } catch (error) {
      return {
        ok: false,
        reason: 'invalid-masking-rule',
        index: i,
        problem: 'invalid regular expression',
        detail: String(error?.message ?? error),
      };
    }
    let count = 0;
    const before = working;
    working = working.replace(pattern, () => {
      count += 1;
      return rule.replacement;
    });
    if (working !== before) changed = true;
    totalMatches += count;
    matchesByRule.push({ index: i, name: rule.name === undefined ? '' : rule.name, matches: count });
  }
  return {
    ok: true,
    maskedText: working,
    log: {
      masking: true,
      applied: true,
      ruleCount,
      matchesByRule,
      totalMatches,
      changed,
      localOnly: true,
    },
  };
}

export function apply(ctx, config = {}) {
  const states = new Map();
  const configMasking = config?.masking !== false;
  const order = typeof config?.order === 'number' ? config.order : 850;
  const toolName = 'phi-pii-masking.mask-context';

  ctx.systemPrompt.section({
    name: 'phi-pii-masking.context',
    order,
    text: (assembleCtx) => {
      const key = sessionKeyFor(assembleCtx);
      if (key === null) return '';
      const entry = states.get(key);
      return entry === undefined ? '' : entry.text;
    },
  });

  ctx.effect(() => () => {
    states.clear();
  });

  ctx.tools.register({
    name: toolName,
    description: 'Mask PHI/PII in supplied synthetic context data with caller-provided executable rules before it can enter agent context. Local only; returns masked text and a non-sensitive masking log.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['mask', 'clear'],
          description: 'mask: validate and install context; clear: remove stored context for the resolved session.',
        },
        data: {
          type: 'string',
          description: 'Raw context data to mask (synthetic/abstract state only). Required for action=mask.',
        },
        rules: {
          type: 'array',
          description: 'Caller-provided recognition/masking rules. Required for enabled masking.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              pattern: { type: 'string' },
              replacement: { type: 'string' },
              flags: { type: 'string' },
            },
            required: ['pattern', 'replacement'],
          },
        },
        masking: {
          type: 'boolean',
          description: 'Per-call masking switch; defaults to true unless plugin config masking is false.',
        },
      },
      required: ['action'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const key = sessionKeyFor(exec);
      if (key === null) {
        return { ok: false, reason: 'missing-session-id', missing: ['session.id'] };
      }
      if (args.action === 'clear') {
        states.delete(key);
        return {
          ok: true,
          cleared: true,
          log: {
            masking: null,
            applied: false,
            ruleCount: 0,
            matchesByRule: [],
            totalMatches: 0,
            changed: false,
            localOnly: true,
          },
        };
      }
      if (args.action !== 'mask') {
        return { ok: false, reason: 'invalid-action', expected: ['mask', 'clear'] };
      }
      if (typeof args.data !== 'string') {
        return { ok: false, reason: 'missing-context-data', missing: ['data'] };
      }
      const useMasking = configMasking && args.masking !== false;
      const result = maskContext(args.data, args.rules, { masking: useMasking });
      if (!result.ok) return result;
      states.set(key, { text: result.maskedText });
      return { ok: true, maskedText: result.maskedText, log: result.log };
    },
  });
}
