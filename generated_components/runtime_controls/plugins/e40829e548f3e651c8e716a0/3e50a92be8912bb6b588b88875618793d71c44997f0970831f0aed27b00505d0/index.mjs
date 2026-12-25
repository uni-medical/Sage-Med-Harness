// LOCKED: false
/**
 * agent-trace-logger — DSH orchestration 叠加插件
 * 以只读方式监听 session/event，把 agent 的全部动作、中间步骤与结果事件
 * 持久化为 NDJSON 轨迹日志。
 */
export const name = 'agent-trace-logger';
export const inject = ['fs']; // 落盘经宿主 fs 服务；若宿主未提供该服务则插件不挂载。
const pathJoin = (...parts) => parts.filter((p) => typeof p === 'string' && p.length > 0).join('/');

const ACCEPTED_KINDS = ['event'];

/**
 * 根据 DSH 事件类型给出种类与步骤标签（纯函数）。
 * @param {any} event 原始会话事件
 * @returns {{kind: string, phase: string}}
 */
export function classifyEvent(event) {
  const type = event && typeof event.type === 'string' ? event.type : 'unknown';
  if (type === 'tool/call' || type === 'tool/request' || type === 'tool/prepare') {
    return { kind: 'action', phase: 'tool-call' };
  }
  if (type === 'tool/result' || type === 'tool/end' || type === 'tool/error') {
    return { kind: 'event', phase: 'tool-result' };
  }
  if (type === 'reasoning/delta' || type === 'reasoning/trace' ||
      type === 'reasoning' || type === 'assistant/content/delta') {
    return { kind: 'midstep', phase: 'reasoning-trace' };
  }
  if (type === 'turn/start') {
    return { kind: 'action', phase: 'turn-start' };
  }
  if (type === 'turn/end') {
    return { kind: 'event', phase: 'turn-end' };
  }
  if (type === 'step/start') {
    return { kind: 'action', phase: 'step-start' };
  }
  if (type === 'step/end') {
    return { kind: 'event', phase: 'step-end' };
  }
  if (type === 'user/message') {
    return { kind: 'event', phase: 'user-message' };
  }
  return { kind: 'event', phase: 'other' };
}

/**
 * 生成一条可逐项对应的 NDJSON 条目（纯函数）。
 */
export function serializeEntry(sessionId, event, seq) {
  const classified = classifyEvent(event);
  const body = event && typeof event === 'object' ? event : { value: event };
  const safe = JSON.stringify({
    seq,
    sessionId,
    kind: classified.kind,
    phase: classified.phase,
    eventType: body.type ?? 'unknown',
    timestamp: body.timestamp ?? body.ts ?? null,
    at: Date.now(),
    event: body,
  });
  return safe;
}

/**
 * 根据会话 id 生成轨迹文件名（纯函数）。
 */
export function sessionLogFilename(sessionId) {
  const raw = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'unknown';
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  return `trace-${cleaned}.ndjson`;
}

/**
 * 纯状态转换：把一个会话事件并入该会话的缓冲状态，返回新状态与是否应刷盘。
 * 状态不跨会话共享。
 */
export function handleSessionEvent(state, sessionId, event, options = {}) {
  const maxLines = options.maxLines ?? 500;
  const flushOnTurnEnd = options.flushOnTurnEnd ?? true;
  const nextSeq = (state.seq ?? 0) + 1;
  const entry = serializeEntry(sessionId, event, nextSeq);
  const buffer = state.buffer.concat(entry);
  const type = event && event.type;
  const shouldFlush = type === 'turn/end' && flushOnTurnEnd === true;
  const shouldRoll = buffer.length >= maxLines;
  return {
    state: { seq: nextSeq, buffer, rolledCount: state.rolledCount ?? 0 },
    shouldFlush,
    shouldRoll,
    entry,
  };
}

/**
 * 生成一批 NDJSON 文本（每批附头部元数据）。
 */
function buildBatch(entries, sessionId, rollIndex) {
  const header = JSON.stringify({
    type: 'trace-header',
    sessionId,
    rollIndex: rollIndex ?? 0,
    at: Date.now(),
    count: entries.length,
  });
  return [header, ...entries].join('\n') + '\n';
}

/**
 * 把一批 NDJSON 写入磁盘：优先追加；宿主仅提供整文件写接口时用累计内容重写。
 */
async function writeBatch(fs, file, payload, fullContent) {
  if (fs && typeof fs.appendFile === 'function') {
    await fs.appendFile(file, payload);
  } else if (fs && typeof fs.append === 'function') {
    await fs.append(file, payload);
  } else if (fs && typeof fs.writeFile === 'function') {
    await fs.writeFile(file, fullContent);
  } else if (fs && typeof fs.write === 'function') {
    await fs.write(file, fullContent);
  } else {
    throw new Error('agent-trace-logger: host fs service does not expose appendFile/append/writeFile/write');
  }
}

/** 共享输出目录解析 */
function resolveOutDir(ctx, config) {
  const di = config?.outDir;
  if (typeof di === 'string' && di.length > 0) return di;
  const cwd = (typeof globalThis.process?.cwd === 'function' && globalThis.process.cwd()) || '/tmp';
  return cwd;
}

/** 会话级状态与写入器 */
export async function apply(ctx, config = {}) {
  const maxLines = config?.maxLines ?? 500;
  const flushOnTurnEnd = config?.flushOnTurnEnd ?? true;
  const outDir = resolveOutDir(ctx, config);
  const states = new Map();
  const written = new Map();
  const writes = new Map();
  const errors = new Map();
  const hostFs = ctx.fs ?? null;

  const ensureState = (sid) => {
    if (!states.has(sid)) {
      states.set(sid, { seq: 0, buffer: [], rolledCount: 0 });
    }
    return states.get(sid);
  };

  const flushSession = async (sid, force = false) => {
    const st = states.get(sid);
    if (!st || st.buffer.length === 0) return;
    const entries = st.buffer;
    st.buffer = [];
    st.rolledCount = (st.rolledCount ?? 0) + 1;
    const file = pathJoin(outDir, sessionLogFilename(sid));
    const payload = buildBatch(entries, sid, st.rolledCount);
    const fullContent = (written.get(sid) ?? '') + payload;
    written.set(sid, fullContent);
    const previousWrite = writes.get(sid);
    const currentWrite = previousWrite
      ? previousWrite.then(() => writeBatch(hostFs, file, payload, fullContent))
      : writeBatch(hostFs, file, payload, fullContent);
    writes.set(sid, currentWrite.catch(() => {}));
    await currentWrite;
  };

  const removeListener = ctx.on('session/event', (session, event) => {
    if (!session || typeof session.id !== 'string') return;
    const sid = session.id;
    const current = ensureState(sid);
    const result = handleSessionEvent(current, sid, event, { maxLines, flushOnTurnEnd });
    states.set(sid, result.state);
    if (result.shouldFlush || result.shouldRoll) {
      errors.delete(sid);
      flushSession(sid, false).catch((err) => {
        errors.set(sid, err && typeof err.message === 'string' ? err.message : String(err));
      });
    }
  }, { global: true });

  // 只读诊断服务：与事件处理共用同一份会话状态表，不写日志、不伪造事件
  ctx.provide('agentTraceLogger', {
    isSubscribed: true,
    outDir,
    maxLines,
    flushOnTurnEnd,
    snapshot: (sessionId) => {
      const st = states.get(sessionId);
      return {
        seq: st?.seq ?? 0,
        bufferLen: st?.buffer?.length ?? 0,
        rolledCount: st?.rolledCount ?? 0,
        lastError: errors.get(sessionId) ?? null,
      };
    },
    sessionIds: () => Array.from(states.keys()),
  });

  // 插件卸载时清理监听器与尚未落盘的条目
  ctx.effect(() => async () => {
    try { if (typeof removeListener === 'function') removeListener(); } catch { /* ignore */ }
    for (const sid of Array.from(states.keys())) {
      try { await flushSession(sid, true); } catch { /* ignore */ }
    }
    for (const sid of Array.from(writes.keys())) {
      try { await writes.get(sid); } catch { /* ignore */ }
    }
    states.clear();
    written.clear();
    writes.clear();
    errors.clear();
  });

  // 返回 undefined（void），避免 Cordis Invalid effect
  return;
}
