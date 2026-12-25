// LOCKED: false
// 宿主通过 globalThis.crypto.randomUUID() 提供唯一 ID，不静态导入 node:crypto。
export const name = 'amid-worker-lifecycle-management';
export const inject = ['loader'];
const STATES = ['initialization','code-editing','evaluation-waiting','feedback-reflection','reassignment','retirement','artifact-preparation'];
const TARGET = {
  heartbeat: 'Heartbeat: 保持既有会话，针对当前焦点给出定向推进提示；不得重置上下文。',
  plateau: 'Plateau heartbeat: 必须做出 pivot 决定并输出公开焦点说明（当前焦点、证据、剩余预算、放弃条件）。',
};
const DEFAULTS = {
  heartbeatIntervalMs: 1000,
  stallIdleMs: 1000,
  maxRetries: 3,
  contextPressureHigh: 0.85,
  diminishingWindows: 2,
  maxAutoTurns: 6,
  maxFocusNoteLen: 2000,
};

export function createConfig(over = {}) {
  const c = { ...DEFAULTS, ...over };
  if (!Number.isFinite(c.heartbeatIntervalMs) || c.heartbeatIntervalMs <= 0) throw new Error('heartbeatIntervalMs must be finite positive');
  if (!Number.isFinite(c.stallIdleMs) || c.stallIdleMs <= 0) throw new Error('stallIdleMs must be finite positive');
  if (!Number.isFinite(c.maxAutoTurns) || c.maxAutoTurns < 1) throw new Error('maxAutoTurns must be >= 1');
  return c;
}

export function createWorkerState(workerId, init = {}) {
  if (!workerId) throw new Error('workerId required');
  const now = init.now ?? 0;
  return {
    workerId,
    state: init.state ?? 'initialization',
    sessionId: init.sessionId ?? null,
    attempts: 0,
    fails: 0,
    lastProgessAt: now,
    lastActivityAt: now,
    enterAt: now,
    heartbeatAt: init.heartbeatAt ?? 0,
    lastScore: null,
    dimimishing: 0,
    autoTurns: 0,
    focus: init.focus ?? 'baseline',
    focusNotes: [],
    pendingIntervention: null,
    retired: false,
    log: [],
  };
}

export function setWorkerState(w, next, now = 0) {
  if (!STATES.includes(next)) throw new Error('unknown worker state: ' + next);
  if (next === w.state) return { from: w.state, to: next, change: false };
  const from = w.state;
  w.state = next;
  w.enterAt = now;
  if (next === 'retirement') w.retired = true;
  w.log.push({ t: now, kind: 'state-change', from, to: next });
  return { from, to: next, change: true };
}

export function observeAttempt(w, attempt = {}, now = 0) {
  w.attempts += 1;
  w.lastActivityAt = now;
  if (attempt.ok === false) w.fails += 1;
  if (Number.isFinite(attempt.score)) {
    if (w.lastScore !== null && attempt.score <= w.lastScore) {
      w.dimimishing += 1;
    } else if (w.lastScore === null || attempt.score > w.lastScore) {
      w.dimimishing = 0;
      w.lastProgessAt = now;
    }
    w.lastScore = attempt.score;
  }
  return w;
}
export function checkHeartbeat(w, now, cfg) {
  if (w.retired) return { fire: false };
  if (now - w.heartbeatAt >= cfg.heartbeatIntervalMs) {
    return { fire: true, kind: 'heartbeat', prompt: TARGET.heartbeat };
  }
  return { fire: false };
}

export function checkPlateau(w, now, cfg) {
  if (w.retired) return { fire: false };
  if (w.dimimishing >= cfg.diminishingWindows) {
    return { fire: true, kind: 'plateau', prompt: TARGET.plateau };
  }
  return { fire: false };
}

export function shouldTargetedIntervent(w, now, cfg) {
  const checks = [
    () => (w.fails >= cfg.maxRetries ? { kind: 'restart', prompt: 'Worker 重新启动：保留会话上下文，恢复执行。' } : null),
    () => (now - w.lastActivityAt >= cfg.stallIdleMs ? { kind: 'stall', prompt: 'Worker 停滞：汇报当前阻塞与下一步动作。' } : null),
    () => (checkPlateau(w, now, cfg).fire ? { kind: 'plateau', prompt: TARGET.plateau, plateau: true } : null),
    () => (checkHeartbeat(w, now, cfg).fire ? { kind: 'heartbeat', prompt: TARGET.heartbeat } : null),
  ];
  for (const f of checks) { const r = f(); if (r) return r; }
  return null;
}
export function buildFocusNote(w, cfg = {}) {
  const f = w.focus;
  const ev = w.log.slice(-5).map(x => `${x.kind}@${x.t}:${x.from ?? ''}->${x.to ?? ''}`).join('; ');
  const budget = Math.max(0, cfg.maxAutoTurns - w.autoTurns);
  const abandoned = 'dimimishing>=' + cfg.diminishingWindows + ' or context>= ' + cfg.contextPressureHigh;
  const note = [
    '### 焦点说明',
    `- 当前焦点（focus）: ${f}`,
    `- 证据（evidence）: 尝试 ${w.attempts} 次，失败 ${w.fails} 次，最近得分 ${w.lastScore ?? 'N/A'}，时间线: ${ev || '无'}`,
    `- 剩余预算（budget）: 剩余 ${budget} 自动回合，入口预算 maxAutoTurns=${cfg.maxAutoTurns}`,
    `- 放弃条件（abandon condition）: ${abandoned}`,
  ].join('\n');
  return note;
}
export function planPopulationReconfig(workers, cfg) {
  return workers.map(w => {
    if (w.retired || w.state === 'retirement') return { workerId: w.workerId, action: 'keep', reason: 'retired' };
    if (w.dimimishing >= cfg.diminishingWindows) return { workerId: w.workerId, action: 'pivot', state: 'reassignment', reason: 'plateau' };
    if ((w.lastScore ?? 0) >= 0 && w.attempts > 0 && w.fails === 0) return { workerId: w.workerId, action: 'shift-finalize', state: 'artifact-preparation', reason: 'accepted' };
    if (w.fails >= cfg.maxRetries) return { workerId: w.workerId, action: 'restart', state: 'code-editing', reason: 'fails' };
    return { workerId: w.workerId, action: 'keep', reason: 'on-track' };
  });
}
export function bindLocal(sessions, id) {
  if (!id) throw new Error('session id required');
  if (!sessions.has(id)) sessions.set(id, { id, workers: [], active: new Map() });
  return sessions.get(id);
}

export async function apply(ctx, config = {}) {
  const cfg = createConfig(config);
  const sessions = new Map();
  const timers = new Set();
  const api = {
    registerWorker: (sessionId, workerId, init = {}) => {
      const c = bindLocal(sessions, sessionId);
      const w = createWorkerState(workerId, { ...init, now: init.now ?? Date.now() });
      c.workers.push(w);
      c.active.set(w.workerId, w);
      return w;
    },
    observe: (sessionId, workerId, event) => {
      const c = sessions.get(sessionId);
      const w = c?.active.get(workerId);
      if (!w) return null;
      const now = event.now ?? Date.now();
      if (event.type === 'attempt') {
        observeAttempt(w, event.data ?? {}, now);
        if ((event.data?.ok) === false || w.fails >= cfg.maxRetries) {
          w.pendingIntervention = { workerId, kind: 'restart', prompt: 'Worker 重试：定向提示后继续同一会话。' };
        }
      } else if (event.type === 'status') {
        setWorkerState(w, event.data.state, now);
      } else if (event.type === 'heartbeat') {
        timers.add(w.workerId);
        w.heartbeatAt = now;
      }
      return w;
    },
    tick: (sessionId, workerId, now) => {
      const c = sessions.get(sessionId);
      const w = c?.active.get(workerId);
      if (!w) return null;
      const r = shouldTargetedIntervent(w, now, cfg);
      if (!r) return null;
      w.heartbeatAt = now;
      return {
        workerId,
        state: w.state,
        intervention: r,
        focusNote: r.plateau ? buildFocusNote(w, cfg) : null,
      };
    },
    reconfig: (sessionId) => {
      const c = sessions.get(sessionId);
      return c ? planPopulationReconfig(c.workers, cfg) : [];
    },
    snapshot: (sessionId) => sessions.get(sessionId) ?? null,
  };
  api.randomId = () => globalThis.crypto.randomUUID();
  ctx.on('session/event', (session, event) => {
    if (!session?.id || event?.type !== 'turn/end') return;
    const c = sessions.get(session.id);
    if (!c) return;
    for (const w of c.active.values()) {
      if (w.retired) continue;
      const note = buildFocusNote(w, cfg);
      if (w.pendingIntervention && w.autoTurns < cfg.maxAutoTurns) {
        w.autoTurns += 1;
        const p = w.pendingIntervention.prompt;
        w.pendingIntervention = null;
        session.append('user/message', { content: [{ type: 'text', text: p }] }, { surfaceOp: 'append' });
        c.lastPending = { workerId: w.workerId, focusNote: note };
      }
    }
  }, { global: true });
  ctx.effect(() => () => {
    timers.clear();
    sessions.clear();
  });
  ctx.provide('amidWorkerLifecycle', api);
}