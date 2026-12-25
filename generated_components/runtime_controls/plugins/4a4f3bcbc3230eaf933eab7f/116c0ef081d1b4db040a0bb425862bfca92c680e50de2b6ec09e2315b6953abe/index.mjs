// LOCKED: false
import { setInterval, clearInterval } from 'node:timers';

export const name = 'med-wall-timeout-artifact-eval';
export const inject = ['tools'];
export const toolName = 'medWallTimeoutArtifactEval';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateRunConfig(input) {
  const wallTimeLimitMs = input?.wallTimeLimitMs;
  if (typeof wallTimeLimitMs !== 'number' || !Number.isFinite(wallTimeLimitMs) || wallTimeLimitMs <= 0) {
    return { ok: false, error: 'wallTimeLimitMs must be an explicit positive finite number' };
  }
  const terminalPriority = input?.terminalPriority;
  if (terminalPriority !== 'timeout' && terminalPriority !== 'submission') {
    return { ok: false, error: 'terminalPriority must be explicitly configured as timeout or submission' };
  }
  const raw = input?.expectedOutputs;
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: 'expectedOutputs must be a non-empty array' };
  }
  const expectedOutputs = [];
  const paths = new Set();
  for (const item of raw) {
    if (
      !isObject(item) ||
      typeof item.caseId !== 'string' ||
      item.caseId.trim().length === 0 ||
      typeof item.path !== 'string' ||
      item.path.trim().length === 0
    ) {
      return { ok: false, error: 'each expected output requires non-empty string caseId and path' };
    }
    if (paths.has(item.path)) {
      return { ok: false, error: 'expected output paths must be unique' };
    }
    paths.add(item.path);
    expectedOutputs.push({ caseId: item.caseId, path: item.path });
  }
  return { ok: true, wallTimeLimitMs, terminalPriority, expectedOutputs };
}

export function createRunState(input) {
  const startedAtMs = input.startedAtMs;
  return {
    sessionId: input.sessionId,
    wallTimeLimitMs: input.wallTimeLimitMs,
    terminalPriority: input.terminalPriority,
    expectedOutputs: input.expectedOutputs.map((item) => ({ caseId: item.caseId, path: item.path })),
    startedAtMs,
    deadlineMs: startedAtMs + input.wallTimeLimitMs,
    status: 'running',
    terminatedAtMs: null,
    submittedAtMs: null,
    artifacts: [],
    evaluation: null,
    cancelRequested: false
  };
}

function normalizeArtifacts(raw) {
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'artifacts must be an array' };
  }
  const artifacts = [];
  for (const item of raw) {
    if (!isObject(item) || typeof item.path !== 'string' || item.path.trim().length === 0) {
      return { ok: false, error: 'each artifact requires a non-empty string path' };
    }
    if (typeof item.writtenAtMs !== 'number' || !Number.isFinite(item.writtenAtMs)) {
      return { ok: false, error: 'each artifact requires finite writtenAtMs' };
    }
    artifacts.push({ path: item.path, writtenAtMs: item.writtenAtMs });
  }
  return { ok: true, artifacts };
}

export function evaluateState(state) {
  if (!state || state.status === 'running') {
    return null;
  }
  if (state.status === 'submitted') {
    const included = state.artifacts.map((item) => item.path).sort();
    return {
      rule: 'submitted',
      timeBoundaryApplied: false,
      cutoffAtMs: state.submittedAtMs,
      includedArtifacts: included,
      excludedArtifacts: [],
      missingOutputs: [],
      zeroCases: [],
      caseScores: {}
    };
  }
  if (state.status === 'timedout') {
    const cutoff = state.terminatedAtMs;
    const includedItems = [];
    const excludedItems = [];
    for (const item of state.artifacts) {
      if (item.writtenAtMs <= cutoff) {
        includedItems.push(item);
      } else {
        excludedItems.push(item);
      }
    }
    includedItems.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    excludedItems.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    const includedPaths = new Set(includedItems.map((item) => item.path));
    const missingOutputs = [];
    const zeroCases = [];
    const seenZero = new Set();
    for (const expected of state.expectedOutputs) {
      if (!includedPaths.has(expected.path)) {
        missingOutputs.push(expected.path);
        if (!seenZero.has(expected.caseId)) {
          seenZero.add(expected.caseId);
          zeroCases.push(expected.caseId);
        }
      }
    }
    const caseScores = {};
    for (const caseId of zeroCases) {
      caseScores[caseId] = 0;
    }
    return {
      rule: 'wall-timeout',
      timeBoundaryApplied: true,
      cutoffAtMs: cutoff,
      includedArtifacts: includedItems.map((item) => item.path),
      excludedArtifacts: excludedItems.map((item) => item.path),
      missingOutputs,
      zeroCases,
      caseScores
    };
  }
  return null;
}

export function mergeArtifacts(state, rawArtifacts) {
  const normalized = normalizeArtifacts(rawArtifacts);
  if (!normalized.ok) {
    return normalized;
  }
  const artifacts = state.artifacts.map((item) => ({ path: item.path, writtenAtMs: item.writtenAtMs }));
  for (const item of normalized.artifacts) {
    const existing = artifacts.find((entry) => entry.path === item.path);
    if (existing) {
      if (existing.writtenAtMs !== item.writtenAtMs) {
        return { ok: false, error: 'conflicting writtenAtMs for artifact ' + item.path };
      }
      continue;
    }
    artifacts.push({ path: item.path, writtenAtMs: item.writtenAtMs });
  }
  const next = { ...state, artifacts };
  next.evaluation = evaluateState(next);
  return { ok: true, state: next };
}

export function markSubmitted(state, nowMs) {
  if (!state || state.status !== 'running') {
    return { ok: false, error: 'run is not running' };
  }
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    return { ok: false, error: 'nowMs must be finite' };
  }
  const deadline = state.deadlineMs;
  if (nowMs > deadline || (nowMs === deadline && state.terminalPriority === 'timeout')) {
    return { ok: false, error: 'wall-time has priority; submission is not accepted' };
  }
  const next = { ...state, status: 'submitted', submittedAtMs: nowMs };
  next.evaluation = evaluateState(next);
  return { ok: true, state: next };
}

export function checkTimeout(state, nowMs) {
  if (!state || state.status !== 'running') {
    return { action: 'none', state };
  }
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    return { action: 'none', state };
  }
  if (state.terminalPriority !== 'timeout' && state.terminalPriority !== 'submission') {
    return { action: 'none', state };
  }
  const reached = state.terminalPriority === 'timeout' ? nowMs >= state.deadlineMs : nowMs > state.deadlineMs;
  if (!reached) {
    return { action: 'none', state };
  }
  const next = { ...state, status: 'timedout', terminatedAtMs: nowMs };
  next.evaluation = evaluateState(next);
  return { action: 'cancel', state: next };
}

export function snapshotState(state) {
  return {
    sessionId: state.sessionId,
    status: state.status,
    terminalPriority: state.terminalPriority,
    wallTimeLimitMs: state.wallTimeLimitMs,
    expectedOutputs: state.expectedOutputs.map((item) => ({ caseId: item.caseId, path: item.path })),
    startedAtMs: state.startedAtMs,
    deadlineMs: state.deadlineMs,
    terminatedAtMs: state.terminatedAtMs,
    submittedAtMs: state.submittedAtMs,
    cancelRequested: state.cancelRequested,
    artifacts: state.artifacts.map((item) => ({ path: item.path, writtenAtMs: item.writtenAtMs })),
    evaluation: state.evaluation === null ? null : JSON.parse(JSON.stringify(state.evaluation))
  };
}

export function apply(ctx, config = {}) {
  const runs = new Map();

  function tickSession(sessionId, nowMs) {
    const record = runs.get(sessionId);
    if (!record) {
      return;
    }
    const decision = checkTimeout(record.state, nowMs);
    if (decision.action !== 'cancel') {
      return;
    }
    const agent = record.agent;
    if (!agent || typeof agent.cancel !== 'function') {
      return;
    }
    try {
      agent.cancel();
    } catch (_error) {
      return;
    }
    runs.set(sessionId, { agent, state: { ...decision.state, cancelRequested: true } });
  }

  function tickAll(nowMs) {
    for (const sessionId of Array.from(runs.keys())) {
      tickSession(sessionId, nowMs);
    }
  }

  function resolveRecord(exec) {
    const sessionId = exec?.agent?.session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, error: 'agent session required' };
    }
    const record = runs.get(sessionId);
    if (!record) {
      return { ok: false, error: 'no wall-time run configured for this session' };
    }
    return { ok: true, sessionId, record };
  }

  ctx.tools.register({
    name: toolName,
    description: '按任务配置监测墙钟上限；超时且尚未成功提交时终止运行，并仅按终止前写入的产物计算案例缺失归零。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'artifacts', 'submitted', 'state'] },
        wallTimeLimitMs: { type: 'number' },
        terminalPriority: { type: 'string', enum: ['timeout', 'submission'] },
        expectedOutputs: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              caseId: { type: 'string' },
              path: { type: 'string' }
            },
            required: ['caseId', 'path']
          }
        },
        artifacts: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              writtenAtMs: { type: 'number' }
            },
            required: ['path', 'writtenAtMs']
          }
        }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const action = args?.action;
      if (action === 'start') {
        const sessionId = exec?.agent?.session?.id;
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          return { ok: false, error: 'agent session required' };
        }
        const validated = validateRunConfig(args);
        if (!validated.ok) {
          return validated;
        }
        const nowMs = Date.now();
        tickSession(sessionId, nowMs);
        const existing = runs.get(sessionId);
        if (existing?.state?.status === 'running') {
          return { ok: false, error: 'a run is already active for this session' };
        }
        const state = createRunState({
          sessionId,
          wallTimeLimitMs: validated.wallTimeLimitMs,
          terminalPriority: validated.terminalPriority,
          expectedOutputs: validated.expectedOutputs,
          startedAtMs: nowMs
        });
        runs.set(sessionId, { agent: exec.agent, state });
        return { ok: true, state: snapshotState(state) };
      }
      if (action === 'artifacts') {
        const resolved = resolveRecord(exec);
        if (!resolved.ok) {
          return resolved;
        }
        const nowMs = Date.now();
        tickSession(resolved.sessionId, nowMs);
        const current = runs.get(resolved.sessionId);
        const merged = mergeArtifacts(current.state, args?.artifacts);
        if (!merged.ok) {
          return merged;
        }
        runs.set(resolved.sessionId, { agent: current.agent, state: merged.state });
        return { ok: true, state: snapshotState(merged.state) };
      }
      if (action === 'submitted') {
        const resolved = resolveRecord(exec);
        if (!resolved.ok) {
          return resolved;
        }
        const nowMs = Date.now();
        tickSession(resolved.sessionId, nowMs);
        const current = runs.get(resolved.sessionId);
        const marked = markSubmitted(current.state, nowMs);
        if (!marked.ok) {
          return marked;
        }
        runs.set(resolved.sessionId, { agent: current.agent, state: marked.state });
        return { ok: true, state: snapshotState(marked.state) };
      }
      if (action === 'state') {
        const resolved = resolveRecord(exec);
        if (!resolved.ok) {
          return resolved;
        }
        tickSession(resolved.sessionId, Date.now());
        const current = runs.get(resolved.sessionId);
        return { ok: true, state: snapshotState(current.state) };
      }
      return { ok: false, error: 'unknown action' };
    }
  });

  ctx.on('agent/created', (payload = {}) => {
    const agent = payload?.agent;
    const sessionId = agent?.session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return;
    }
    const record = runs.get(sessionId);
    if (record) {
      runs.set(sessionId, { agent, state: record.state });
    }
  }, { global: true });

  ctx.on('session/event', (session, _event) => {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return;
    }
    tickSession(sessionId, Date.now());
  }, { global: true });

  const timer = setInterval(() => tickAll(Date.now()), 10);
  ctx.effect(() => () => {
    clearInterval(timer);
    runs.clear();
  });
  return undefined;
}
