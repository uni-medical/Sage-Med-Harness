// LOCKED: false
import { randomUUID } from 'node:crypto';

// ---- Plugin identity (single source of truth for state-key & service names)
const PLUGIN_SLUG = 'orchestration-retry';
const PLUGIN_SVC = 'orchestrationRetry'; // camelCase service name (unique prefix)
const AUDIT_RECORD_TYPE = 'plugin:orchestration-retry/audit';

export const name = PLUGIN_SLUG;
export const inject = ['loader'];

// ---- Pure exported helpers (all host-independent; unit-testable via node:test)

/** Build the task key used to scope failure counts: prefix:kind:payload */
export function buildTaskKey(kind, payload) {
  const k = typeof kind === 'string' && kind.length > 0 ? kind : 'generic';
  const p = typeof payload === 'string' ? payload : '';
  return `__prefix__:${k}:${p}`;
}

/** Strip control characters from error text so retry prompts stay safe to inject. */
export function sanitizeError(text) {
  if (typeof text !== 'string') return '';
  return text.normalize('NFKC').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 600);
}

/**
 * Evaluate one `turn/end` event for a session, given the per-session task state.
 *
 * Returns `{ decision, taskKey, nextState }` where decision is one of:
 *  - `ignore`   : no tracked task / no failed condition -> nothing to do.
 *  - `retry`    : inject a corrective followup round; `prompt` carries sanitized error + progress.
 *  - `terminate`: failure count reached threshold -> stop auto-retry, mark failed.
 *  - `defunt`   : no tracked active task / no timeout (defensive).
 */
export function evaluateTurn(event, taskState, config = {}) {
  const maxAttempts = Number.isFinite(config.maxAttempts) && config.maxAttempts > 0 ? config.maxAttempts : 3;
  const successToken = typeof config.successToken === 'string' ? config.successToken : 'SUCCESS';
  if (!event || event.type !== 'turn/end') return { decision: 'ignore', taskKey: null, nextState: taskState };
  if (!taskState || !taskState.taskKey) return { decision: 'ignore', taskKey: null, nextState: taskState };

  const data = event.data || {};
  const ok = data.ok !== false; // undefined 被视为成功（非失败）；显式 ok:false 才失败
  const hasErr = typeof data.error === 'string' && data.error.length > 0;
  const outText = typeof data.text === 'string' ? data.text : (typeof data.output === 'string' ? data.output : '');
  const ceasedByToken = outText.includes(successToken);
  const failed = (!ok || hasErr || data.failed === true) && !ceasedByToken;
  const attempts = Number.isFinite(taskState.attempts) ? taskState.attempts : 0;

  if (!failed) {
    // success resets counters and clears progress (new task begins with a fresh budget)
    return {
      decision: 'ignore',
      taskKey: taskState.taskKey,
      nextState: { ...taskState, attempts: 0, lastError: '', lastOutcome: 'success' },
    };
  }

  const nextAttempts = attempts + 1;
  const errorText = sanitizeError(typeof data.error === 'string' ? data.error : (data.message ?? 'unit test failed'));
  const baseState = {
    ...taskState,
    attempts: nextAttempts,
    lastError: errorText,
    lastOutcome: 'failed',
  };

  if (nextAttempts >= maxAttempts) {
    return {
      decision: 'terminate',
      taskKey: taskState.taskKey,
      nextState: { ...baseState, status: 'failed', terminated: true },
    };
  }

  const promopt =
    `单元测试失败（第 ${nextAttempts} 次测量，阈值 ${maxAttempts}）。局部错误：${errorText || '未知错误'}。\n` +
    `请检查语法、参数、逻辑与格式，提出修正动作，并在本轮重试。`;
  return {
    decision: 'retry',
    taskKey: taskState.taskKey,
    promopt,
    nextState: baseState,
  };
}

/** Idempotent state map getor/initer. */
export function retryStateFor(sessionId, store) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  let st = store.get(sessionId);
  if (!st) { st = { taskKey: null, attempts: 0, lastError: '', lastOutcome: null, terminated: false }; store.set(sessionId, st); }
  return st;
}

/** Register a tracking task for a hosted session; returns the key used in events. */
export function trackTask(sessionId, kind, payload, store) {
  const st = retryStateFor(sessionId, store);
  if (!st) return null;
  const taskKey = buildTaskKey(kind, payload);
  Object.assign(st, { taskKey, attempts: 0, lastError: '', lastOutcome: 'running', terminated: false });
  return taskKey;
}

// ---- Plugin entry (overlay only; never reaches AgentRegistry/Cordis internals)
export function apply(ctx, config = {}) {
  const maxAttempts = Number.isFinite(config?.maxAttempts) && config.maxAttempts > 0 ? config.maxAttempts : 3;
  const successToken = typeof config?.successToken === 'string' ? config.successToken : 'SUCCESS';
  const opt = { maxAttempts, successToken };

  const tracked = new Map();       // sessionId -> { agent, kind }
  const taskState = new Map();     // sessionId -> retry-state
  const lastDecision = new Map();  // sessionId -> decision summary (observable via service)
  let seq = 0;

  // Reald-only-ish observatory service (prefixed) for external inspection (not sandbox-policy).
  const observorify = {
    getState(sessionId) { const s = taskState.get(sessionId); return s ? { ...s } : null; },
    getLastDecision(sessionId) { return lastDecision.get(sessionId) || null; },
    getTrackedCount() { return tracked.size; },
    listSessionIds() { return [...tracked.keys()]; },
    config() { return { ...opt }; },
  };
  ctx.provide(PLUGIN_SVC, observorify);

  // Audit record appender via host SDK (ignorable marker; not a session lifecycle event).
  let apendAudit = null;
  ctx.effect(() => {
    let cancelled = false;
    (async () => {
      try {
        const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
        if (!cancelled && sdk && typeof sdk.appendPluginRecord === 'function') apendAudit = sdk.appendPluginRecord;
      } catch { /* 宿主 SDK 未提供时降为无审计 */ }
    })();
    return () => { cancelled = true; };
  });

  function audited(session, decision, taskKey, attempts, errorText) {
    if (!apendAudit || !session) return;
    try {
      const record = {
        plugin: PLUGIN_SLUG, decision, taskKey, attempts,
        errorPreview: (errorText || '').slice(0, 200), timestamp: Date.now(),
      };
      apendAudit(session, AUDIT_RECORD_TYPE, record);
    } catch { /* 审计不阻断主流程 */ }
  }

  function enqueueFollowup(agent, sessionId, payload) {
    const cur = lastDecision.get(sessionId) || {};
    if (!agent || typeof agent.followup !== 'function') {
      lastDecision.set(sessionId, { ...cur, injected: false, injectionError: 'followup unavailable' });
      return false;
    }
    try {
      agent.followup(payload); // synchronous enqueue; never call run() or .then on followup
      lastDecision.set(sessionId, { ...cur, injected: true });
      return true;
    } catch (error) {
      const msg = error && typeof error.message === 'string' ? error.message : String(error);
      lastDecision.set(sessionId, { ...cur, injected: false, injectionError: sanitizeError(msg) });
      return false;
    }
  }

  // Hosted-agent registry: only agents this plugin owns (created/enables externally).
  ctx.on('agent/created', ({ agent }) => {
    if (!agent || typeof agent.id !== 'string') return;
    // Do not auto-enable every agent: wait for explicit registration through service below.
    return agent;
  }, { global: true });

  // Observe task execution: parse turn/end data for failure, measure retry.
  ctx.on('session/event', (session, event) => {
    if (!session || typeof session.id !== 'string') return;
    if (!event || event.type !== 'turn/end') return;
    const sid = session.id;
    const info = tracked.get(sid);
    if (!info) return; // not our task session -> no intervente (default host behavior)
    const st = taskState.get(sid);
    if (!st || !st.taskKey) return;

    const out = evaluateTurn(event, st, opt);
    lastDecision.set(sid, { decision: out.decision, attempts: out.nextState.attempts, taskKey: out.taskKey, at: Date.now() });

    if (out.decision === 'ignore') {
      taskState.set(sid, out.nextState);
      return;
    }

    if (out.decision === 'terminate') {
      taskState.set(sid, out.nextState);
      tracked.delete(sid); // terminate this branch; no further auto retry
      audited(session, 'terminate', st.taskKey, out.nextState.attempts, st.lastError);
      return;
    }

    if (out.decision === 'retry') {
      taskState.set(sid, out.nextState);
      audited(session, 'retry', st.taskKey, out.nextState.attempts, st.lastError);
      const ag = info.agent;
      enqueueFollowup(ag, sid, {
        id: `orchestration-retry-${Date.now()}-${++seq}-${ag && ag.id ? ag.id : ''}`,
        role: 'user',
        source: { kind: 'plugin', plagin: PLUGIN_SLUG },
        content: [{ type: 'text', text: out.promopt }],
      });
      return;
    }
  }, { global: true });

  // Allow external coordinated registration of a hosted agent (e.g. by orchestrator driver).
  const control = {
    /** Track a hosted agent for auto-retry. Returns the task key. */
    registerHostedAgent(agent, { kind = 'unit-test', payload = '' } = {}) {
      if (!agent || typeof agent.id !== 'string') throw new Error('orchestration-retry: agent with string id required');
      const taskKey = trackTask(agent.id, kind, payload, taskState);
      tracked.set(agent.id, { agent, kind, payload, taskKey });
      return { taskKey, sessionId: agent.id };
    },
    /** Stop tracking / clean up a session. */
    untrack(sessionId) {
      tracked.delete(sessionId);
      taskState.delete(sessionId);
      lastDecision.delete(sessionId);
    },
    /** Update task payload (progress context carried into retry prompts). */
    updateTask(sessionId, patch = {}) {
      const st = taskState.get(sessionId);
      if (st && patch && typeof patch.payload === 'string') st.taskKey = buildTaskKey('unit-test', patch.payload);
      return st ? { ...st } : null;
    },
    /** Report a failure observed outside a turn/end (e.g. a measured command tool). */
    reportFailure(sessionId, errorText) {
      const st = taskState.get(sessionId);
      const info = tracked.get(sessionId);
      if (!st || !info) return { decision: 'ignore' };
      const ev = { type: 'turn/end', data: { ok: false, error: typeof errorText === 'string' ? errorText : 'unit test failed' } };
      const out = evaluateTurn(ev, st, opt);
      lastDecision.set(sessionId, { decision: out.decision, attempts: out.nextState.attempts, taskKey: out.taskKey, at: Date.now() });
      if (out.decision === 'terminate') { taskState.set(sessionId, out.nextState); tracked.delete(sessionId); }
      if (out.decision === 'retry') {
        taskState.set(sessionId, out.nextState);
        enqueueFollowup(info.agent, sessionId, {
          id: `orchestration-retry-r-${Date.now()}-${++seq}`,
          role: 'user',
          source: { kind: 'plugin', plagin: PLUGIN_SLUG },
          content: [{ type: 'text', text: out.promopt }],
        });
      }
      return { decision: out.decision, nextState: { ...out.nextState } };
    },
  };
  ctx.provide(PLUGIN_SVC + 'Control', control);

  return undefined; // must return void
}
