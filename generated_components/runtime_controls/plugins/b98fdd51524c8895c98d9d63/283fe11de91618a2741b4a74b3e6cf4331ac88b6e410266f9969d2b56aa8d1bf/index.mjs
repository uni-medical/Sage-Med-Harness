// LOCKED: false
const name = 'candidate-acceptance-gate';
const inject = ['sessionQuery', 'loader'];
const STATE_SERVICE = 'candidateAcceptanceGate';
const EVIDENCE_EVENT = 'plugin:candidate-acceptance-gate/evidence';
const DECISION_EVENT = 'candidateAcceptanceGate/decision';
const ACCEPTED_EVENT = 'candidateAcceptanceGate/accepted';
const REJECTED_EVENT = 'candidateAcceptanceGate/rejected';
const DEFAULT_MEASUREMENT_NOISE = 0.1;
const DEFAULT_SIGNIFICANT_MEMORY_INCREASE = 200;

export function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

export function evaluateCandidate(evidence, thresholds) {
  const ev = evidence && typeof evidence === 'object' ? evidence : {};
  const th = thresholds && typeof thresholds === 'object' ? thresholds : {};
  const missing = [];
  const noise = isFiniteNumber(th.measurementNoise) && th.measurementNoise >= 0 ? th.measurementNoise : null;
  const memTh = isFiniteNumber(th.significantMemoryIncrease) && th.significantMemoryIncrease >= 0 ? th.significantMemoryIncrease : null;
  if (noise === null) missing.push('measurementNoise');
  if (memTh === null) missing.push('significantMemoryIncrease');
  if (typeof ev.concordanceGatePassed !== 'boolean') missing.push('concordanceGatePassed');
  if (!isFiniteNumber(ev.runtime)) missing.push('runtime');
  if (!isFiniteNumber(ev.peakMemory)) missing.push('peakMemory');
  if (!isFiniteNumber(ev.baselineRuntime)) missing.push('baselineRuntime');
  if (!isFiniteNumber(ev.baselinePeakMemory)) missing.push('baselinePeakMemory');
  if (missing.length > 0) {
    return { decision: 'incomplete', accepted: false, criteria: null, missing };
  }
  const runtimeImprovement = ev.baselineRuntime > 0
    ? (ev.baselineRuntime - ev.runtime) / ev.baselineRuntime
    : (ev.baselineRuntime - ev.runtime);
  const improvementExceedsNoise = runtimeImprovement > noise;
  const memoryIncrease = ev.peakMemory - ev.baselinePeakMemory;
  const memoryNotSignificantlyIncreased = memoryIncrease <= memTh;
  const criteria = {
    concordanceGatePassed: ev.concordanceGatePassed,
    runtimeImprovement,
    measurementNoise: noise,
    improvementExceedsNoise,
    memoryIncrease,
    significantMemoryIncrease: memTh,
    memoryNotSignificantlyIncreased,
  };
  const accepted = ev.concordanceGatePassed && improvementExceedsNoise && memoryNotSignificantlyIncreased;
  return { decision: accepted ? 'accept' : 'reject', accepted, criteria, missing: [] };
}

export function createGateState(initialBest = null) {
  const sessions = new Map();
  return {
    sessions,
    get(sessionId) {
      if (!sessions.has(sessionId)) {
        sessions.set(sessionId, {
          currentBest: initialBest ? { ...initialBest } : null,
          lastDecision: null,
          pending: null,
          history: [],
        });
      }
      return sessions.get(sessionId);
    },
    setBest(sessionId, best) {
      const s = this.get(sessionId);
      s.currentBest = best ? { ...best } : null;
      return s;
    },
    setPending(sessionId, evidence) {
      this.get(sessionId).pending = evidence ? { ...evidence } : null;
      return this;
    },
    record(sessionId, decision, result) {
      const s = this.get(sessionId);
      const entry = {
        at: new Date().toISOString(),
        decision,
        accepted: !!result.accepted,
        criteria: result.criteria || null,
        missing: result.missing || [],
      };
      s.lastDecision = entry;
      s.history.push(entry);
      if (s.history.length > 200) s.history.shift();
      return entry;
    },
    clear(sessionId) {
      sessions.delete(sessionId);
    },
  };
}

function normalizeEvidence(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    candidateVersion: typeof raw.candidateVersion === 'string' ? raw.candidateVersion : null,
    concordanceGatePassed: raw.concordanceGatePassed,
    runtime: raw.runtime,
    peakMemory: raw.peakMemory,
    baselineRuntime: raw.baselineRuntime,
    baselinePeakMemory: raw.baselinePeakMemory,
  };
}

function extractEventEvidence(eventData) {
  if (!eventData || typeof eventData !== 'object') return null;
  const candidate = eventData.candidate && typeof eventData.candidate === 'object' ? eventData.candidate : eventData;
  const merged = {
    candidateVersion: candidate.candidateVersion,
    concordanceGatePassed: candidate.concordanceGatePassed,
    runtime: candidate.runtime,
    peakMemory: candidate.peakMemory,
    baselineRuntime: candidate.baselineRuntime,
    baselinePeakMemory: candidate.baselinePeakMemory,
  };
  const hasAny = ['concordanceGatePassed', 'runtime', 'peakMemory', 'baselineRuntime', 'baselinePeakMemory']
    .some((k) => merged[k] !== undefined);
  return hasAny ? merged : null;
}

async function findLatestAuditEvidence(ctx, sessionId) {
  if (typeof ctx?.sessionQuery?.readSession !== 'function') return null;
  try {
    const session = await ctx.sessionQuery.readSession(sessionId);
    if (!session || typeof session !== 'object') return null;
    const list = Array.isArray(session.events) ? session.events : (Array.isArray(session.records) ? session.records : []);
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const e = list[i];
      if (!e || typeof e !== 'object') continue;
      if (e.type === EVIDENCE_EVENT && e.data !== undefined && e.data !== null) {
        let data = e.data;
        if (typeof data === 'string') {
          try { data = JSON.parse(data); } catch (_parseErr) { continue; }
        }
        if (data && typeof data === 'object') return normalizeEvidence(data);
      }
    }
  } catch (_err) {
    return null;
  }
  return null;
}

export function apply(ctx, config = {}) {
  let measurementNoise = isFiniteNumber(config?.measurementNoise) && config.measurementNoise >= 0 ? config.measurementNoise : DEFAULT_MEASUREMENT_NOISE;
  let significantMemoryIncrease = isFiniteNumber(config?.significantMemoryIncrease) && config.significantMemoryIncrease >= 0 ? config.significantMemoryIncrease : DEFAULT_SIGNIFICANT_MEMORY_INCREASE;
  let enabled = config?.enabled !== false;
  const state = createGateState(config?.initialBest || null);

  function thresholds() {
    return { measurementNoise, significantMemoryIncrease };
  }

  async function processTurnEnd(sessionId, eventData) {
    const prior = state.get(sessionId);
    let evidence = state.get(sessionId).pending || extractEventEvidence(eventData);
    if (!evidence) {
      evidence = await findLatestAuditEvidence(ctx, sessionId);
    } else {
      evidence = normalizeEvidence(evidence) || evidence;
    }
    const currentBest = prior.currentBest;

    if (!enabled) {
      if (evidence) {
        state.setBest(sessionId, {
          version: evidence.candidateVersion || 'accepted-' + entryId(),
          runtime: evidence.runtime,
          peakMemory: evidence.peakMemory,
        });
      }
      const entry = state.record(sessionId, 'disabled-bypass', { accepted: true, criteria: null, missing: [] });
      state.setPending(sessionId, null);
      const payload = {
        sessionId,
        decision: 'disabled-bypass',
        accepted: true,
        currentBest: state.get(sessionId).currentBest,
        at: entry.at,
      };
      if (typeof ctx?.emit === 'function') {
        ctx.emit(DECISION_EVENT, payload);
        ctx.emit(ACCEPTED_EVENT, payload);
      }
      return payload;
    }

    if (evidence && currentBest) {
      const withBaseline = { ...evidence };
      if (withBaseline.baselineRuntime === undefined || withBaseline.baselineRuntime === null) withBaseline.baselineRuntime = currentBest.runtime;
      if (withBaseline.baselinePeakMemory === undefined || withBaseline.baselinePeakMemory === null) withBaseline.baselinePeakMemory = currentBest.peakMemory;
      evidence = withBaseline;
    }
    const result = evaluateCandidate(evidence, thresholds());
    if (result.decision === 'incomplete') {
      const entry = state.record(sessionId, 'incomplete', result);
      state.setPending(sessionId, null);
      const payload = {
        sessionId,
        decision: 'incomplete',
        accepted: false,
        missing: result.missing,
        currentBest: state.get(sessionId).currentBest,
        at: entry.at,
      };
      if (typeof ctx?.emit === 'function') ctx.emit(DECISION_EVENT, payload);
      return payload;
    }

    if (result.accepted) {
      const newBest = {
        version: evidence.candidateVersion || 'accepted-' + entryId(),
        runtime: evidence.runtime,
        peakMemory: evidence.peakMemory,
      };
      state.setBest(sessionId, newBest);
    }
    const entry = state.record(sessionId, result.decision, result);
    state.setPending(sessionId, null);
    const payload = {
      sessionId,
      decision: result.decision,
      accepted: result.accepted,
      criteria: result.criteria,
      currentBest: state.get(sessionId).currentBest,
      at: entry.at,
    };
    if (typeof ctx?.emit === 'function') {
      ctx.emit(DECISION_EVENT, payload);
      if (result.accepted) ctx.emit(ACCEPTED_EVENT, payload);
      else ctx.emit(REJECTED_EVENT, payload);
    }
    return payload;
  }

  function entryId() {
    return globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : 'id-' + Math.random().toString(36).slice(2, 10);
  }

  const service = {
    getState(sessionId) {
      return state.get(sessionId);
    },
    getThresholds() {
      return { measurementNoise, significantMemoryIncrease };
    },
    setThresholds(next) {
      if (next && typeof next === 'object') {
        if (Object.prototype.hasOwnProperty.call(next, 'measurementNoise')) measurementNoise = next.measurementNoise;
        if (Object.prototype.hasOwnProperty.call(next, 'significantMemoryIncrease')) significantMemoryIncrease = next.significantMemoryIncrease;
      }
      return { measurementNoise, significantMemoryIncrease };
    },
    getBest(sessionId) {
      return state.get(sessionId).currentBest;
    },
    setBest(sessionId, best) {
      return state.setBest(sessionId, best);
    },
    isEnabled() {
      return enabled;
    },
    setEnabled(flag) {
      enabled = !!flag;
      return enabled;
    },
    submitEvidence(sessionId, evidence) {
      return state.setPending(sessionId, normalizeEvidence(evidence) || evidence);
    },
    evaluateTurnEnd(sessionId, eventData) {
      return processTurnEnd(sessionId, eventData);
    },
    async submitEvidenceForSession(sessionId, evidence) {
      const normalized = normalizeEvidence(evidence);
      const raw = normalized && (normalized.concordanceGatePassed !== undefined) ? normalized : evidence;
      if (typeof ctx?.loader?.import === 'function') {
        try {
          const mod = await ctx.loader.import('@deepseek-ai/dsh-session');
          const appendPluginRecord = mod && typeof mod.appendPluginRecord === 'function' ? mod.appendPluginRecord : null;
          if (appendPluginRecord) {
            try {
              const session = await ctx.sessionQuery.readSession(sessionId);
              if (session) {
                appendPluginRecord(session, EVIDENCE_EVENT, raw);
              }
            } catch (_e) {
              // 无真实 Session 实例可调用时，只保留插件内待判定状态
            }
          }
        } catch (_err) {
          // loader 不可用时仅保留插件内待判定状态
        }
      }
      return state.setPending(sessionId, raw);
    },
  };

  if (typeof ctx.provide === 'function') ctx.provide(STATE_SERVICE, service);

  const onEvent = (session, event) => {
    if (!event || event.type !== 'turn/end') return;
    const sessionId = session && typeof session.id === 'string' ? session.id : null;
    if (!sessionId) return;
    processTurnEnd(sessionId, event.data).catch(() => {});
  };
  if (typeof ctx.on === 'function') ctx.on('session/event', onEvent);


}

export { name, inject };
