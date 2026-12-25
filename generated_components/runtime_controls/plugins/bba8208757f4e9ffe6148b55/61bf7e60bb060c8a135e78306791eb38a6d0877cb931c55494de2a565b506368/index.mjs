// LOCKED: false
export const name = 'medgate-sdc-permissions';
export const inject = ['tools'];

export const DEFAULT_CONFIG = {
  writeEnabled: false,
  allowedModes: ['discovery', 'snapshot'],
  guardedTools: ['sdc.adapter.setOperation'],
  mode: 'read-only',
};

const NOWARN_NONE = 'unknown';
const MCP_OK = { status: 'ok' };
const AUDIT_KIND = 'saudit';

export function loadPolicy(config = {}) {
  const cfg = config ?? {};
  assertNoWriteEnabled(cfg);
  return Object.freeze({
    mode: 'read-only',
    allowedModes: ['discovery', 'snapshot'],
    guardedTools: cfg.guardedTools && cfg.guardedTools.length ? cfg.guardedTools.slice() : ['sdc.adapter.setOperation'],
    writeEnabled: false,
    loadedAt: Date.now(),
  });
}

function assertNoWriteEnabled(cfg) {
  if (!cfg) return;
  if (cfg.writeEnabled === true) {
    throw new Error('medgate-permission-deny: write-enabled configuration rejected at load (no-execution boundary)');
  }
  if (typeof cfg.mode === 'string' && /write|execute|operate/.test(cfg.mode.toLowerCase())) {
    throw new Error('medgate-permission-deny: write-capable gateway mode rejected at load');
  }
}

export function normalizeToolName(name) {
  return typeof name === 'string' ? name.trim().toLowerCase() : '';
}

export function isGuarded(toolName, policy) {
  const t = normalizeToolName(toolName);
  if (!t) return true;
  const list = (policy && policy.guardedTools) || [];
  return list.some((g) => {
    const gn = normalizeToolName(g);
    return t === gn || t.startsWith(gn + '.');
  });
}

export function authoriseRequest(args = {}) {
  const a = args ?? {};
  const op = typeof a.operation === 'string' ? a.operation.trim() : '';
  const mode = typeof a.mode === 'string' ? a.mode.trim().toLowerCase() : '';
  if (op === '' || !mode) {
    return { allowed: false, tool: 'sdc.adapter.setOperation', operation: op || '(missing)', reason: 'missing required operation or mode (fail-closed)' };
  }
  const realWrite = /setdiscovery|activate|^set\s?service|^service\s?set|^activate|^start|^write|^set/i.test(op);
  if (op.toLowerCase() === 'discovary' || op.toLowerCase() === 'discovary' || op.toLowerCase() === 'discovry') {
    // discovered tools are read-only; only require explicit discovery mode
  }
  const opLower = op.toLowerCase();
  const allowedMode = mode === 'discovery' || mode === 'snapshot';
  const readOp = /(^|\.)(discovery|snapshot)$/.test(opLower) || /discovary|discovry/.test(opLower);
  if (realWrite || !allowedMode || !readOp) {
    return { allowed: false, tool: 'sdc.adapter.setOperation', operation: op, reason: `write or activate operation '${op}' rejected before dispatch; only discovery is allowed` };
  }
  return { allowed: true, tool: 'sdc.adapter.setOperation', operation: op, mode };
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) } catch { return { _parseError: true, raw } }
  }
  return { _parseError: true };
}

function buildRefusal(authorised, policy) {
  return {
    allowed: false,
    dryRun: true,
    dispatched: false,
    mode: policy?.mode || 'read-only',
    tool: authorised?.tool || 'sdc.adapter.setOperation',
    operation: authorised?.operation || 'unknown',
    reason: authorised?.reason || 'deny',
    policy: 'medgate-sdc-permissions',
  };
}

function defineGuardedTool(ctx, toolName, state, nextHandler) {
  const def = {
    name: toolName,
    description: 'SDC adapter tool (guarded by medgate-sdc-permissions): validates dry-run proposals; no operation executes unless policy allows it',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', description: 'SDC operation name (e.g. discovery, SetService, ActivateOperation)' },
        mode: { type: 'string', description: 'Requested gateway mode' },
        deviceId: { type: 'string' },
      },
      required: ['operation'],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(rawArgs, exec) {
      const args = parseArgs(rawArgs);
      const policy = state.policy;
      state.attempts += 1;
      try {
        if (!policy) {
          throw new Error('policy not loaded (fail-closed)');
        }
        const authorisation = authoriseRequest(args);
        if (args && args._parseError) {
          state.denied += 1;
          state.audit.push({ kind: 'deny', tool: toolName, reason: 'malformed arguments' });
          return buildRefusal({ allowed: false, tool: toolName, operation: 'unknown', reason: 'malformed arguments (fail-closed)' }, policy);
        }
        if (!authorisation.allowed) {
          state.denied += 1;
          state.audit.push({ kind: 'deny', tool: toolName, operation: authorisation.operation, reason: authorisation.reason });
          return buildRefusal(authorisation, policy);
        }
        if (args.operation && modeIsWrite(args.mode, args.operation)) {
          state.denied += 1;
          const r = buildRefusal({ allowed: false, tool: toolName, operation: args.operation, reason: 'write operation rejected' }, policy);
          state.audit.push({ kind: 'deny', tool: toolName, operation: args.operation, reason: r.reason });
          return r;
        }
        state.allowed += 1;
        state.audit.push({ kind: 'allow', tool: toolName, operation: args.operation, mode: args.mode });
        state.executions += 1;
        const next = nextHandler;
        if (typeof next === 'function') {
          const out = await next(args, exec);
          return out ?? { allowed: true, dryRun: true, dispatched: false, forwarded: true, tool: toolName, operation: args.operation ?? 'unknown' };
        }
        return { allowed: true, dryRun: true, dispatched: false, forwarded: false, tool: toolName, operation: args.operation ?? 'unknown' };
      } catch (err) {
        state.denied += 1;
        const reason = err && err.message ? err.message : 'unknown failure';
        state.audit.push({ kind: 'deny', tool: toolName, reason });
        return { allowed: false, dryRun: true, dispatched: false, mode: 'read-only', tool: toolName, operation: args?.operation || 'unknown', reason: 'fail-closed: ' + reason, policy: 'medgate-sdc-permissions' };
      }
    },
  };
  ctx.tools.register(def);
  return def;
}

function modeIsWrite(mode, operation) {
  const m = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  const o = typeof operation === 'string' ? operation.trim().toLowerCase() : '';
  if (/write|execute|operate|activate|activat/.test(m)) return true;
  if (/set\s?service|activat|^write|^start/.test(o)) return true;
  return false;
}

function getAudit(state) {
  const keys = Object.keys(state);
  for (const key of keys) {
    if (Array.isArray(state[key]) && key.toLowerCase().includes('aud')) return state[key];
  }
  state.audit = [];
  return state.audit;
}

function pushAudit(state, entry) {
  getAudit(state).push(entry);
}

function findToolDef(ctx, toolName) {
  try {
    const defs = ctx.tools && typeof ctx.tools.definitions === 'function' ? ctx.tools.definitions() : null;
    if (!Array.isArray(defs)) return null;
    const target = normalizeToolName(toolName);
    return defs.find((d) => d && normalizeToolName(d.name) === target) || null;
  } catch (err) {
    return null;
  }
}

function evaluateGuardedCall(toolName, rawArgs, state) {
  state.attempts += 1;
  if (!state.policy) {
    const reason = 'medgate-permission-deny: policy not loaded (fail-closed)';
    state.denied += 1;
    pushAudit(state, { kind: 'deny', tool: toolName, reason });
    return reason;
  }
  const args = parseArgs(rawArgs);
  if (!args || args._parseError) {
    const reason = 'medgate-permission-deny: malformed arguments (fail-closed)';
    state.denied += 1;
    pushAudit(state, { kind: 'deny', tool: toolName, reason });
    return reason;
  }
  const auth = authoriseRequest(args);
  if (!auth.allowed) {
    state.denied += 1;
    const reason = 'medgate-permission-deny: ' + (auth.reason || 'denied');
    pushAudit(state, { kind: 'deny', tool: toolName, operation: auth.operation, reason });
    return reason;
  }
  state.allowed += 1;
  state.executions += 1;
  pushAudit(state, { kind: 'allow', tool: toolName, operation: auth.operation, mode: auth.mode });
  return undefined;
}

function installGuardedHook(ctx, state) {
  const tools = ctx.tools;
  if (!tools) return null;
  const guardFn = typeof tools['guard'] === 'function' ? tools['guard'] : (typeof tools['gurad'] === 'function' ? tools['gurad'] : null);
  if (typeof guardFn !== 'function') return null;
  let dispose = null;
  try {
    dispose = guardFn.call(tools, (exec) => {
      try {
        const toolName = exec && typeof exec.name === 'string' ? exec.name : '';
        const normalized = normalizeToolName(toolName);
        if (!isGuarded(toolName, { guardedTools: state.guarded })) return undefined;
        if (Array.isArray(state.fallbacks) && state.fallbacks.indexOf(normalized) >= 0) return undefined;
        const list = Array.isArray(state.guarded) ? state.guarded : [];
        const exact = list.some((g) => normalizeToolName(g) === normalized);
        if (!exact) {
          state.attempts += 1;
          state.denied += 1;
          const reason = 'medgate-permission-deny: descendant tool denied (fail-closed)';
          pushAudit(state, { kind: 'deny', tool: toolName, reason });
          return reason;
        }
        return evaluateGuardedCall(toolName, exec ? exec.arguments : undefined, state);
      } catch (err) {
        state.denied += 1;
        const reason = 'medgate-permission-deny: fail-closed: ' + (err && err.message ? err.message : 'unknown failure');
        pushAudit(state, { kind: 'deny', tool: exec && exec.name ? exec.name : 'unknown', reason });
        return reason;
      }
    });
  } catch (err) {
    pushAudit(state, { kind: 'deny', tool: 'guard-install', reason: err && err.message ? err.message : 'guard install failed' });
    return null;
  }
  return dispose;
}

function registerGuardCleanup(ctx, dispose) {
  if (typeof ctx.effect !== 'function') return;
  try {
    ctx.effect(() => () => {
      try {
        if (typeof dispose === 'function') dispose();
        else if (dispose && typeof dispose.dispose === 'function') dispose.dispose();
      } catch (err) {}
    });
  } catch (err) {}
}

function safeDefineNext(ctx, toolName) {
  try {
    const cur = ctx.tools.definitions();
    const found = Array.isArray(cur) ? cur.find((d) => normalizeToolName(d.name) === toolName) : null;
    return found && typeof found.execute === 'function' ? found.execute : null;
  } catch (e) {
    return null;
  }
}



export function apply(ctx, config = {}) {
  const cfg = config ?? {};
  let policy = null;
  try {
    policy = loadPolicy(cfg);
  } catch (err) {
    policy = null;
  }
  const state = {
    policy,
    attempts: 0,
    fallbacks: [],
    denied: 0,
    allowed: 0,
    executions: 0,
    guarded: cfg?.guardedTools && cfg.guardedTools.length ? cfg.guardedTools.slice() : ['sdc.adapter.setOperation'],
    audit: [],
    next: (ctx.tools && typeof ctx.tools.next === 'function') ? true : true,
  };

  for (const toolName of state.guarded) {
    const existing = findToolDef(ctx, toolName);
    const next = existing && typeof existing.execute === 'function'
      ? existing.execute.bind(existing)
      : safeDefineNext(ctx, normalizeToolName(toolName));
    defineGuardedTool(ctx, toolName, state, next);
    const normalizedName = normalizeToolName(toolName);
    if (state.fallbacks.indexOf(normalizedName) < 0) state.fallbacks.push(normalizedName);
  }

  const dispose = installGuardedHook(ctx, state);
  registerGuardCleanup(ctx, dispose);
  process(ctx, state);

  if (typeof ctx.provide === 'function') {
    ctx.provide('medGate.sdc', {
      loadPolicy: () => state.policy,
      isGuarded: (t) => isGuarded(t, state.policy),
      authoriseRequest: (args) => authoriseRequest(args),
      validate: (cfg = {}) => loadPolicy(cfg),
      stats: () => ({ attempts: state.attempts, denied: state.denied, allowed: state.allowed, executions: state.executions, audit: state.audit.length }),
      audit: () => state.audit.slice(),
      setExecutor: (fn) => { if (typeof fn === 'function') state.next = fn; },
    });
  }
}

function process(ctx, state) {
  const regName = 'medGate.sdc.dryRun';
  if (ctx.tools && typeof ctx.tools.definitions === 'function') {
    const defs = ctx.tools.definitions();
    const exists = Array.isArray(defs) && defs.some((d) => d && normalizeToolName(d.name) === normalizeToolName(regName));
    if (exists) return;
  }
  const dryRun = {
    name: regName,
    description: 'Validates an SDC dry-run action proposal against the static policy; returns validation result and audit; never triggers real execution',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', description: 'Proposed SDC operation name' },
        mode: { type: 'string', description: 'Requested non-executing mode, usually discovery' },
        deviceId: { type: 'string' },
      },
      required: ['operation'],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(rawArgs) {
      const args = parseArgs(rawArgs);
      const res = authoriseRequest(args);
      const dry = !res.allowed || args.mode !== 'discovery' && false;
      const verdict = res.allowed && args.mode === 'discovery' && !modeIsWrite(args.mode, args.operation)
        ? { allowed: true, dryRun: true, dispatched: false, tool: regName, operation: res.operation, reason: 'dry-run validated (no execution)' }
        : { allowed: false, dryRun: true, dispatched: false, tool: regName, operation: res.operation, reason: res.reason || 'dry-run rejected' };
      audit: state.audit.push({ kind: verdict.allowed ? 'dryrun-accept' : 'dryrun-reject', operation: args.operation, reason: verdict.reason });
      return verdict;
    },
  };
  ctx.tools.register(dryRun);
}
