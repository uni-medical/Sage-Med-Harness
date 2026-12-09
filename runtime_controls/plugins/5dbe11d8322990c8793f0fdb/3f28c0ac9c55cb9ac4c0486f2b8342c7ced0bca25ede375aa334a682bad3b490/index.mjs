// LOCKED: false
// LOCKED: false
// ProtAgents (arXiv:2402.04268) plan-review + tool-error-repair feedback as a
// deterministic extension of the native DSH Agent loop: observe real session
// events, keep a per-session ledger, expose it as a readable service.
const PLUGIN_NAME = 'protagents-review-loop';
const SERVICE_KEY = 'protagentsReviewLoop';
const SECTION_NAME = 'protagents-review-loop/status';

const ERROR_CLASSES = ['json-syntax', 'missing-parameter', 'unknown-function', 'type-mismatch', 'other'];

// JSON parser diagnostics seen in real tool output ("Expecting ',' delimiter",
// "Expecting value: line 1 column 1", "Expecting property name enclosed...",
// "Unexpected token ... in JSON at position N").
const JSON_SYNTAX_PATTERNS = [
  /expecting\s+(?:value|property\s+name|double-quoted\s+property\s+name|'.*'|,)/i,
  /expecting\s+.*delimiter/i,
  /unexpected\s+token/i,
  /\bjson\b/i,
  /\bjson\.parse\b/i,
  /trailing\s+comma/i,
];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normalizeName(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length === 0 ? null : t;
}

function sessionKey(sessionId) {
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : '__default__';
}

// schema: { fnName: { required: string[], optional?: string[] } }
function validateSchema(schema) {
  if (!isPlainObject(schema)) throw new TypeError('schema must be a plain object');
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    const name = normalizeName(k);
    if (name === null) throw new TypeError('schema keys must be non-empty strings');
    if (!isPlainObject(v)) throw new TypeError(`schema[${name}] must be a plain object`);
    const required = v.required === undefined ? [] : v.required;
    const optional = v.optional === undefined ? [] : v.optional;
    if (!Array.isArray(required) || !required.every((x) => typeof x === 'string')) {
      throw new TypeError(`schema[${name}].required must be a string array`);
    }
    if (!Array.isArray(optional) || !optional.every((x) => typeof x === 'string')) {
      throw new TypeError(`schema[${name}].optional must be a string array`);
    }
    out[name] = { required: [...required], optional: [...optional] };
  }
  return out;
}

function stableArgsKey(args) {
  const keys = Object.keys(args).sort();
  return JSON.stringify(args, keys);
}

// plan: { steps: [{ id?: string, fn: string, args?: object }], schema? }
function reviewPlan(plan, schema) {
  const sch = validateSchema(schema);
  if (!isPlainObject(plan)) throw new TypeError('plan must be a plain object');
  const steps = plan.steps;
  if (!Array.isArray(steps)) throw new TypeError('plan.steps must be an array');
  const issues = [];
  const seen = new Map();
  steps.forEach((step, idx) => {
    if (!isPlainObject(step)) {
      issues.push({ index: idx, code: 'invalid-step', message: 'step must be an object' });
      return;
    }
    const fn = normalizeName(step.fn);
    if (fn === null) {
      issues.push({ index: idx, code: 'missing-function', message: 'step has no function name' });
      return;
    }
    const spec = sch[fn];
    if (!spec) {
      issues.push({ index: idx, code: 'unknown-function', function: fn, message: `function '${fn}' is not in the tool registry` });
      return;
    }
    const args = step.args === undefined ? {} : step.args;
    if (!isPlainObject(args)) {
      issues.push({ index: idx, code: 'invalid-args', function: fn, message: 'args must be an object' });
      return;
    }
    const missing = spec.required.filter((p) => !(p in args));
    if (missing.length > 0) {
      issues.push({ index: idx, code: 'missing-parameter', function: fn, missing, message: `missing required parameter(s): ${missing.join(', ')}` });
    }
    const allowed = new Set([...spec.required, ...spec.optional]);
    const extra = Object.keys(args).filter((p) => !allowed.has(p));
    if (extra.length > 0) {
      issues.push({ index: idx, code: 'unexpected-parameter', function: fn, extra, message: `unexpected parameter(s): ${extra.join(', ')}` });
    }
    const key = fn + '|' + stableArgsKey(args);
    if (seen.has(key)) {
      issues.push({ index: idx, code: 'duplicate-step', function: fn, duplicateOf: seen.get(key), message: `duplicate of step ${seen.get(key)}` });
    } else {
      seen.set(key, idx);
    }
  });
  return {
    verdict: issues.length === 0 ? 'approved' : 'needs-revision',
    stepCount: steps.length,
    issueCount: issues.length,
    issues,
  };
}

function classifyError(errorText) {
  if (typeof errorText !== 'string') return 'other';
  const t = errorText.trim();
  if (t.length === 0) return 'other';
  if (JSON_SYNTAX_PATTERNS.some((pattern) => pattern.test(t))) return 'json-syntax';
  if (/unknown function|no such function|not a registered (?:function|tool)|unrecognized (?:function|tool)/i.test(t)) return 'unknown-function';
  if (/missing|required|not provided|undefined parameter|must be supplied/i.test(t)) return 'missing-parameter';
  if (/type|expected .* got|invalid argument/i.test(t)) return 'type-mismatch';
  return 'other';
}

const REPAIR_HINTS = {
  'json-syntax': 'rebuild the argument payload as strict JSON (double quotes, no trailing commas) and retry',
  'missing-parameter': 'supply the missing required parameter(s) and retry',
  'unknown-function': 'select a function present in the tool registry and retry',
  'type-mismatch': 'coerce the argument to the declared type and retry',
  other: 'inspect the error text, adjust the call, and retry',
};

function buildRepairDirective(call) {
  if (!isPlainObject(call)) throw new TypeError('call must be a plain object');
  const fn = normalizeName(call.fn);
  if (fn === null) throw new TypeError('call.fn must be a non-empty string');
  const errorText = typeof call.error === 'string' ? call.error : '';
  const errorClass = classifyError(errorText);
  const hint = REPAIR_HINTS[errorClass];
  return {
    function: fn,
    errorClass,
    hint,
    retryable: errorClass !== 'unknown-function',
    message: `${fn} failed (${errorClass}): ${hint}`,
  };
}

function createLedger() {
  return {
    plans: [],
    errors: [],
    retries: [],
    lastVerdict: 'pending',
  };
}

function summarize(ledger) {
  const planIssues = ledger.plans.reduce((n, p) => n + p.issueCount, 0);
  const unresolved = ledger.errors.filter((e) => !e.resolved).length;
  let verdict = 'pending';
  if (ledger.plans.length > 0 || ledger.errors.length > 0) {
    if (unresolved > 0) verdict = 'unresolved';
    else if (planIssues > 0 && ledger.plans.every((p) => p.verdict !== 'approved')) verdict = 'needs-revision';
    else if (ledger.retries.some((r) => r.ok)) verdict = 'repaired';
    else verdict = 'approved';
  }
  return {
    verdict,
    planReviews: ledger.plans.length,
    planIssues,
    toolErrors: ledger.errors.length,
    unresolvedErrors: unresolved,
    successfulRetries: ledger.retries.filter((r) => r.ok).length,
  };
}

function messageText(message) {
  if (!isPlainObject(message)) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (isPlainObject(block) && typeof block.text === 'string') return block.text;
      return '';
    })
    .filter((text) => text.length > 0)
    .join('\n');
}

function errorTextOf(data, message) {
  const parts = [];
  if (isPlainObject(data.error)) {
    if (typeof data.error.code === 'string' && data.error.code.length > 0) parts.push(data.error.code);
    if (typeof data.error.reason === 'string' && data.error.reason.length > 0) parts.push(data.error.reason);
  } else if (typeof data.error === 'string' && data.error.length > 0) {
    parts.push(data.error);
  }
  const text = messageText(message);
  if (text.length > 0) parts.push(text);
  return parts.join('\n');
}

// Translate real DSH session events into ledger updates. tool/call carries the
// tool name and callId; tool/result answers that callId and signals failure via
// message.isError (plus an optional error record). A later successful result of
// the same tool is the retry the paper's critic would have advised.
function createSessionObserver(service) {
  const callNames = new Map();
  const awaitingRetry = new Set();
  const pendingKey = (sessionId, fn) => `${sessionId}\u0000${fn}`;

  return function observeSessionEvent(session, event) {
    if (!session || !event || typeof event !== 'object') return;
    const sessionId = normalizeName(session.id) || normalizeName(session.sessionId);
    if (sessionId === null) return;
    const data = isPlainObject(event.data) ? event.data : isPlainObject(event.payload) ? event.payload : {};

    if (event.type === 'tool/call') {
      const fn = normalizeName(data.name);
      const callId = typeof data.callId === 'string' && data.callId.length > 0 ? data.callId : null;
      if (fn !== null && callId !== null) callNames.set(callId, fn);
      return;
    }
    if (event.type !== 'tool/result') return;

    const message = isPlainObject(data.message) ? data.message : {};
    const callId = typeof message.toolCallId === 'string' && message.toolCallId.length > 0 ? message.toolCallId : null;
    const fn = normalizeName(data.name ?? data.function ?? data.tool) ?? (callId === null ? null : callNames.get(callId) ?? null);
    if (callId !== null) callNames.delete(callId);
    if (fn === null) return;

    const failed = message.isError === true || data.error !== undefined;
    if (failed) {
      try {
        service.reportToolError(sessionId, { fn, error: errorTextOf(data, message) });
        awaitingRetry.add(pendingKey(sessionId, fn));
      } catch (_e) { /* malformed event data must not break the host turn */ }
      return;
    }
    if (awaitingRetry.delete(pendingKey(sessionId, fn))) {
      try {
        service.reportRetry(sessionId, { fn, ok: true });
      } catch (_e) { /* ignore malformed events */ }
    }
  };
}

function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const cfg = isPlainObject(config) ? config : {};
  let registry = validateSchema(cfg.schema === undefined ? {} : cfg.schema);
  const ledgers = new Map();

  function ledgerFor(sessionId) {
    const key = sessionKey(sessionId);
    let l = ledgers.get(key);
    if (!l) {
      l = createLedger();
      ledgers.set(key, l);
    }
    return l;
  }

  function setSchema(next) {
    registry = validateSchema(next);
    return registry;
  }

  const service = {
    reviewPlan(sessionId, plan, schemaOverride) {
      const l = ledgerFor(sessionId);
      let active = registry;
      if (schemaOverride !== undefined) {
        active = validateSchema(schemaOverride);
      } else if (isPlainObject(plan) && plan.schema !== undefined) {
        active = validateSchema(plan.schema);
      }
      const result = reviewPlan(plan, active);
      l.plans.push(result);
      l.lastVerdict = summarize(l).verdict;
      return result;
    },
    reportToolError(sessionId, call) {
      const l = ledgerFor(sessionId);
      const directive = buildRepairDirective(call);
      const entry = { ...directive, resolved: false, seq: l.errors.length };
      l.errors.push(entry);
      l.lastVerdict = summarize(l).verdict;
      return directive;
    },
    reportRetry(sessionId, retry) {
      if (!isPlainObject(retry)) throw new TypeError('retry must be a plain object');
      const fn = normalizeName(retry.fn);
      if (fn === null) throw new TypeError('retry.fn must be a non-empty string');
      const l = ledgerFor(sessionId);
      const ok = retry.ok === true;
      l.retries.push({ function: fn, ok });
      if (ok) {
        for (let i = l.errors.length - 1; i >= 0; i -= 1) {
          if (l.errors[i].function === fn && !l.errors[i].resolved) {
            l.errors[i].resolved = true;
            break;
          }
        }
      }
      l.lastVerdict = summarize(l).verdict;
      return summarize(l);
    },
    summary(sessionId) {
      return summarize(ledgerFor(sessionId));
    },
    reset(sessionId) {
      ledgers.delete(sessionKey(sessionId));
    },
    // Runtime registry adoption: install config is empty, so the caller (or the
    // host profile) supplies the live tool contract when it reviews a plan.
    setSchema,
    registerSchema: setSchema,
    setToolSchema: setSchema,
    registerToolSchema: setSchema,
    configure(options) {
      if (!isPlainObject(options)) throw new TypeError('configure options must be a plain object');
      if ('schema' in options) setSchema(options.schema);
      return service;
    },
    getSchema() {
      return validateSchema(registry);
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', createSessionObserver(service));
  }

  return service;
}

export {
  PLUGIN_NAME,
  SERVICE_KEY,
  SECTION_NAME,
  ERROR_CLASSES,
  validateSchema,
  reviewPlan,
  classifyError,
  buildRepairDirective,
  summarize,
  createSessionObserver,
  apply,
};
export const name = PLUGIN_NAME;
export const inject = [];