// LOCKED: false
export const name = 'postprocess-format-dedup-switch';
export const inject = [];

const FORMAT_FLAGS = /^[imsu]*$/;
const STANDARD_FLAGS = /^[gimsu]*$/;

function compileRegExp(pattern, flags, fullMatch, allowGlobal) {
  if (typeof pattern !== 'string' || pattern.length === 0) return null;
  const f = flags === undefined || flags === null ? '' : flags;
  if (typeof f !== 'string') return null;
  const allowed = allowGlobal ? STANDARD_FLAGS : FORMAT_FLAGS;
  if (!allowed.test(f)) return null;
  try {
    return new RegExp(fullMatch ? '^(?:' + pattern + ')$' : pattern, f);
  } catch (error) {
    return null;
  }
}

export function calibrateFormat(draft, schema) {
  if (typeof draft !== 'string') return { text: draft, applied: false, reason: 'invalid-draft', errors: ['invalid:draft'] };
  if (schema === undefined || schema === null) return { text: draft, applied: false, reason: 'missing-schema', errors: ['missing:answerSchema'] };
  if (typeof schema !== 'object' || Array.isArray(schema)) return { text: draft, applied: false, reason: 'invalid-schema', errors: ['invalid:answerSchema'] };
  const errors = [];
  let labels = [];
  if (schema.allowedLabels !== undefined) {
    if (!Array.isArray(schema.allowedLabels) || schema.allowedLabels.some((item) => typeof item !== 'string' || item.length === 0)) {
      errors.push('invalid:answerSchema.allowedLabels');
    } else {
      labels = schema.allowedLabels;
    }
  }
  let patterns = [];
  if (schema.allowedPatterns !== undefined) {
    if (!Array.isArray(schema.allowedPatterns)) {
      errors.push('invalid:answerSchema.allowedPatterns');
    } else {
      for (let i = 0; i < schema.allowedPatterns.length; i += 1) {
        const item = schema.allowedPatterns[i];
        const re = item && typeof item === 'object' && !Array.isArray(item) ? compileRegExp(item.regex, item.flags, true, false) : null;
        if (!re) errors.push('invalid:answerSchema.allowedPatterns[' + i + ']');
        else patterns.push(re);
      }
    }
  }
  if (labels.length === 0 && patterns.length === 0) errors.push('missing:answerSchema.allowed');
  const compiledRules = [];
  if (!Array.isArray(schema.rules) || schema.rules.length === 0) {
    errors.push('missing:answerSchema.rules');
  } else {
    for (let i = 0; i < schema.rules.length; i += 1) {
      const rule = schema.rules[i];
      if (!rule || typeof rule !== 'object' || Array.isArray(rule) || typeof rule.output !== 'string' || rule.output.length === 0) {
        errors.push('invalid:answerSchema.rules[' + i + ']');
        continue;
      }
      const re = compileRegExp(rule.regex, rule.flags, false, false);
      if (!re) {
        errors.push('invalid:answerSchema.rules[' + i + '].regex');
        continue;
      }
      compiledRules.push({ re, output: rule.output });
    }
  }
  if (errors.length > 0) return { text: draft, applied: false, reason: 'invalid-schema', errors };
  const matched = compiledRules.filter((rule) => rule.re.test(draft));
  if (matched.length === 0) return { text: draft, applied: false, reason: 'no-match', errors: [] };
  if (matched.length > 1) return { text: draft, applied: false, reason: 'ambiguous', errors: [] };
  const output = matched[0].output;
  const allowed = labels.includes(output) || patterns.some((re) => re.test(output));
  if (!allowed) return { text: draft, applied: false, reason: 'invalid-output', errors: [] };
  return { text: output, applied: true, reason: 'matched', errors: [] };
}

export function standardizeOutput(text, spec) {
  if (typeof text !== 'string') return { text, applied: false, reason: 'invalid-text', errors: ['invalid:draft'] };
  if (spec === undefined || spec === null) return { text, applied: false, reason: 'missing-standardize', errors: ['missing:standardize'] };
  if (typeof spec !== 'object' || Array.isArray(spec)) return { text, applied: false, reason: 'invalid-standardize', errors: ['invalid:standardize'] };
  const errors = [];
  const steps = [];
  if (!Array.isArray(spec.rules) || spec.rules.length === 0) {
    errors.push('missing:standardize.rules');
  } else {
    for (let i = 0; i < spec.rules.length; i += 1) {
      const rule = spec.rules[i];
      if (!rule || typeof rule !== 'object' || Array.isArray(rule) || typeof rule.replacement !== 'string') {
        errors.push('invalid:standardize.rules[' + i + ']');
        continue;
      }
      const re = compileRegExp(rule.regex, rule.flags, false, true);
      if (!re) {
        errors.push('invalid:standardize.rules[' + i + '].regex');
        continue;
      }
      steps.push({ re, replacement: rule.replacement });
    }
  }
  if (errors.length > 0) return { text, applied: false, reason: 'invalid-standardize', errors };
  let out = text;
  for (const step of steps) out = out.replace(step.re, step.replacement);
  return { text: out, applied: true, reason: 'standardized', errors: [] };
}

export function runPostprocess(input, outputMap) {
  const errors = [];
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : null;
  if (!src || typeof src.draft !== 'string') {
    return { deliveryText: null, formatApplied: false, dedupApplied: false, dedupHit: false, mapWrite: false, formatReason: 'invalid-draft', dedupReason: 'invalid-draft', errors: ['invalid:draft'] };
  }
  let text = src.draft;
  let formatApplied = false;
  let formatReason = null;
  const fs = src.formatSwitch;
  if (fs === undefined || fs === null) {
    errors.push('missing:formatSwitch');
    formatReason = 'missing-switch';
  } else if (typeof fs !== 'boolean') {
    errors.push('invalid:formatSwitch');
    formatReason = 'invalid-switch';
  } else if (fs === true) {
    const formatted = calibrateFormat(text, src.answerSchema);
    for (const item of formatted.errors) errors.push(item);
    formatReason = formatted.reason;
    if (formatted.applied) {
      text = formatted.text;
      formatApplied = true;
    }
  } else {
    formatReason = 'off';
  }
  let dedupApplied = false;
  let dedupHit = false;
  let mapWrite = false;
  let dedupReason = null;
  const ds = src.dedupSwitch;
  if (ds === undefined || ds === null) {
    errors.push('missing:dedupSwitch');
    dedupReason = 'missing-switch';
  } else if (typeof ds !== 'boolean') {
    errors.push('invalid:dedupSwitch');
    dedupReason = 'invalid-switch';
  } else if (ds === true) {
    if (typeof src.sessionId !== 'string' || src.sessionId.length === 0) {
      errors.push('missing:sessionId');
      dedupReason = 'missing-session';
    } else if (!(outputMap instanceof Map)) {
      errors.push('missing:outputMap');
      dedupReason = 'missing-map';
    } else if (typeof src.inputKey !== 'string' || src.inputKey.length === 0) {
      errors.push('missing:inputKey');
      dedupReason = 'missing-key';
    } else if (outputMap.has(src.inputKey)) {
      const cached = outputMap.get(src.inputKey);
      if (typeof cached !== 'string') {
        errors.push('invalid:outputMap');
        dedupReason = 'invalid-map-value';
      } else {
        text = cached;
        dedupApplied = true;
        dedupHit = true;
        dedupReason = 'hit';
      }
    } else {
      const standardized = standardizeOutput(text, src.standardize);
      for (const item of standardized.errors) errors.push(item);
      dedupReason = standardized.reason;
      if (standardized.applied) {
        text = standardized.text;
        outputMap.set(src.inputKey, text);
        dedupApplied = true;
        mapWrite = true;
        dedupReason = 'miss-standardized';
      }
    }
  } else {
    dedupReason = 'off';
  }
  return { deliveryText: text, formatApplied, dedupApplied, dedupHit, mapWrite, formatReason, dedupReason, errors };
}

export function apply(ctx, config = {}) {
  const sessions = new Map();
  const serviceName = 'postprocessFormatDedup';

  function execute(input) {
    const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    if (src.dedupSwitch === true && typeof src.sessionId === 'string' && src.sessionId.length > 0) {
      const existing = sessions.get(src.sessionId);
      const map = existing === undefined ? new Map() : existing;
      const result = runPostprocess(src, map);
      if (result.mapWrite && existing === undefined) sessions.set(src.sessionId, map);
      return result;
    }
    return runPostprocess(src, undefined);
  }

  function sessionIdOf(session, event) {
    const candidates = [session?.id, session?.sessionId, event?.sessionId];
    for (const item of candidates) {
      if (typeof item === 'string' && item.length > 0) return item;
    }
    return null;
  }

  function packetOf(event) {
    const data = event ? event.data : null;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (data.postprocess && typeof data.postprocess === 'object' && !Array.isArray(data.postprocess)) return data.postprocess;
    if (typeof data.draft === 'string' && ('formatSwitch' in data || 'dedupSwitch' in data)) return data;
    return null;
  }

  ctx.on('session/event', (session, event) => {
    const sid = sessionIdOf(session, event);
    const type = event && typeof event.type === 'string' ? event.type : '';
    if (sid && (type === 'session/end' || type === 'session/closed' || type === 'session/deleted')) {
      sessions.delete(sid);
      return;
    }
    const packet = packetOf(event);
    if (!packet || !sid) return;
    const result = execute({
      sessionId: sid,
      draft: packet.draft,
      formatSwitch: packet.formatSwitch,
      dedupSwitch: packet.dedupSwitch,
      answerSchema: packet.answerSchema,
      inputKey: packet.inputKey,
      standardize: packet.standardize
    });
    if (typeof packet.draft === 'string' && typeof result.deliveryText === 'string') {
      packet.draft = result.deliveryText;
    }
  });

  ctx.provide(serviceName, {
    processDelivery(input) {
      return execute(input);
    },
    readOutputMap(sessionId) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return [];
      const map = sessions.get(sessionId);
      return map === undefined ? [] : Array.from(map.entries());
    },
    clearSession(sessionId) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return false;
      return sessions.delete(sessionId);
    }
  });

  ctx.effect(() => () => {
    sessions.clear();
  });
  return undefined;
}
