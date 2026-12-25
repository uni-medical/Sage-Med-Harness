// LOCKED: false
export const name = 'skip-empty-snapshot';

export const inject = ['tools', 'loader'];

export function parseSnapshotEmpty(snapshot) {
  let value = snapshot;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return { ok: false, reason: 'invalid-snapshot-json' };
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: 'invalid-snapshot' };
  }
  if (typeof value.empty !== 'boolean') {
    return { ok: false, reason: 'missing-snapshot-empty-flag' };
  }
  return { ok: true, empty: value.empty };
}

export function evaluateSnapshotGate(snapshot, skipEnabled) {
  if (skipEnabled === undefined) {
    return { ok: false, action: 'blocked', skipped: false, reason: 'missing-skip-switch', missing: ['skipEnabled'] };
  }
  if (typeof skipEnabled !== 'boolean') {
    return { ok: false, action: 'blocked', skipped: false, reason: 'invalid-skip-switch' };
  }
  const parsed = parseSnapshotEmpty(snapshot);
  if (!parsed.ok) {
    return { ok: false, action: 'blocked', skipped: false, reason: parsed.reason };
  }
  if (parsed.empty && skipEnabled) {
    return { ok: true, action: 'skip', skipped: true, snapshotEmpty: true, skipEnabled: true, reason: 'empty-snapshot' };
  }
  if (parsed.empty) {
    return { ok: true, action: 'continue', skipped: false, snapshotEmpty: true, skipEnabled: false, reason: 'skip-disabled' };
  }
  return { ok: true, action: 'continue', skipped: false, snapshotEmpty: false, skipEnabled, reason: 'non-empty-snapshot' };
}

export function createGateStore() {
  const sessions = new Map();
  const requireKey = (value, field) => {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error('invalid ' + field);
    }
    return value;
  };
  const copy = (record) => (record ? { ...record } : null);
  return {
    recordDecision(sessionId, episodeId, decision) {
      requireKey(sessionId, 'sessionId');
      requireKey(episodeId, 'episodeId');
      if (!decision || decision.ok !== true || (decision.action !== 'skip' && decision.action !== 'continue') || typeof decision.snapshotEmpty !== 'boolean' || typeof decision.skipEnabled !== 'boolean') {
        throw new Error('invalid gate decision');
      }
      let state = sessions.get(sessionId);
      if (!state) {
        state = new Map();
        sessions.set(sessionId, state);
      }
      const record = {
        episodeId,
        action: decision.action,
        skipped: decision.action === 'skip',
        snapshotEmpty: decision.snapshotEmpty,
        skipEnabled: decision.skipEnabled,
        reason: decision.reason
      };
      state.set(episodeId, record);
      return copy(record);
    },
    getDecision(sessionId, episodeId) {
      requireKey(sessionId, 'sessionId');
      requireKey(episodeId, 'episodeId');
      const state = sessions.get(sessionId);
      return state ? copy(state.get(episodeId)) : null;
    },
    getSkipMarker(sessionId, episodeId) {
      requireKey(sessionId, 'sessionId');
      requireKey(episodeId, 'episodeId');
      const state = sessions.get(sessionId);
      const record = state ? state.get(episodeId) : null;
      return record && record.skipped ? copy(record) : null;
    },
    listSkipped(sessionId) {
      requireKey(sessionId, 'sessionId');
      const state = sessions.get(sessionId);
      if (!state) return [];
      const skipped = [];
      for (const record of state.values()) {
        if (record.skipped) skipped.push(copy(record));
      }
      return skipped;
    },
    clearSession(sessionId) {
      if (typeof sessionId === 'string') sessions.delete(sessionId);
    },
    clearAll() {
      sessions.clear();
    }
  };
}

export async function apply(ctx, config = {}) {
  const sessionSdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  const appendPluginRecord = sessionSdk.appendPluginRecord;
  const gateStore = createGateStore();

  ctx.effect(() => () => {
    gateStore.clearAll();
  });

  ctx.provide('skipEmptySnapshotGateService', {
    getDecision: (sessionId, episodeId) => gateStore.getDecision(sessionId, episodeId),
    getSkipMarker: (sessionId, episodeId) => gateStore.getSkipMarker(sessionId, episodeId),
    listSkipped: (sessionId) => gateStore.listSkipped(sessionId),
    clearSession: (sessionId) => gateStore.clearSession(sessionId)
  });

  ctx.tools.register({
    name: 'skipEmptySnapshotGate',
    description: '合成快照事件后门控：快照 empty 为真且 skipEnabled 为真时记录跳过标记并短路后续合成规划与审计派发；否则放行。仅接受抽象合成标志，不处理真实患者数据。',
    parameters: {
      type: 'object',
      properties: {
        episodeId: { type: 'string' },
        snapshot: {
          type: 'object',
          properties: { empty: { type: 'boolean' } },
          required: ['empty']
        },
        skipEnabled: { type: 'boolean' },
        nextStagePrompt: { type: 'string' }
      },
      required: ['episodeId', 'snapshot', 'skipEnabled']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!args || typeof args.episodeId !== 'string' || args.episodeId.trim().length === 0) {
        throw new Error('invalid arguments: episodeId must be a non-empty string');
      }
      if (args.skipEnabled === undefined) {
        throw new Error('missing required configuration: skipEnabled');
      }
      if (typeof args.skipEnabled !== 'boolean') {
        throw new Error('invalid arguments: skipEnabled must be boolean');
      }
      const parsed = parseSnapshotEmpty(args.snapshot);
      if (!parsed.ok) {
        throw new Error('invalid arguments: snapshot.' + parsed.reason);
      }
      if (args.nextStagePrompt !== undefined && (typeof args.nextStagePrompt !== 'string' || args.nextStagePrompt.trim().length === 0)) {
        throw new Error('invalid arguments: nextStagePrompt must be a non-empty string when provided');
      }
      const decision = evaluateSnapshotGate(args.snapshot, args.skipEnabled);
      if (!decision.ok) {
        throw new Error('invalid arguments: ' + decision.reason);
      }

      const agent = exec?.agent;
      const session = agent?.session;
      const sessionId = session?.id ?? agent?.id;
      if (!agent || !sessionId) {
        return { applied: false, action: 'blocked', skipped: false, dispatched: false, reason: 'missing-session-context', episodeId: args.episodeId };
      }

      const record = gateStore.recordDecision(sessionId, args.episodeId, decision);
      if (decision.action === 'skip') {
        let recordWritten = false;
        if (session && typeof appendPluginRecord === 'function') {
          try {
            await appendPluginRecord(session, 'plugin:skip-empty-snapshot/skip', {
              episodeId: args.episodeId,
              action: 'skip',
              snapshotEmpty: true,
              skipEnabled: true,
              reason: decision.reason
            });
            recordWritten = true;
          } catch {
            recordWritten = false;
          }
        }
        return { applied: true, action: 'skip', skipped: true, dispatched: false, recordWritten, marker: record, episodeId: args.episodeId };
      }

      let dispatched = false;
      if (typeof args.nextStagePrompt === 'string' && args.nextStagePrompt.trim().length > 0) {
        agent.followup({
          id: globalThis.crypto.randomUUID(),
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: args.nextStagePrompt }]
        });
        dispatched = true;
      }
      return { applied: true, action: 'continue', skipped: false, reason: decision.reason, dispatched, marker: null, episodeId: args.episodeId };
    }
  });
}
