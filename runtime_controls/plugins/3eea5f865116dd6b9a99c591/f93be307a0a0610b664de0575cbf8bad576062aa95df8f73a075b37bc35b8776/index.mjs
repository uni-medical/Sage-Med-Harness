// LOCKED: false
// LOCKED: false
// LOCKED: false
// Noise-aware champion promotion gate + analyst direction ranking.
// The plugin publishes an evaluation service; feedback enters the gate through two ignorable
// `plugin:autoscientists-eval-gate/*` records that the host commits with appendPluginRecord, and
// a global session/event observer folds those same records back exactly once. It never drives
// the Agent loop, injects context or mutates state of unrelated turns.

export const name = 'autoscientists-eval-gate';
export const inject = ['sessions', 'loader'];

// Persistence surface: two ignorable extension records owned by this plugin. The host grammar
// requires `plugin:` followed by slash-separated lowercase segments, and the payload must be
// plain JSON so an older reader can skip the record without failing on an unknown event type.
export const RECORD_CHAMPION = 'plugin:autoscientists-eval-gate/champion';
export const RECORD_EXPERIMENT = 'plugin:autoscientists-eval-gate/experiment';

const DEFAULTS = {
  noiseMultiplier: 2,
  defaultNoiseBand: 0.01,
  minPairsToEstimate: 3,
  pairsToLock: 5,
  coldSampleThreshold: 3,
  // Exploration bonus for cold directions, expressed in units of the noise sigma so the
  // ranking stays scale-free and a warm above-noise direction can outrank a single
  // cold below-noise direction.
  coldBonus: 2,
  lowEffectPenalty: 0.5,
};

function num(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  return v;
}

function nonNegInt(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return v;
}

// Pooled within-pair standard deviation of duplicate-seed measurements.
export function pooledNoise(pairs) {
  if (!Array.isArray(pairs)) throw new TypeError('pairs must be an array');
  if (pairs.length === 0) return null;
  let sum = 0;
  for (const p of pairs) {
    if (!Array.isArray(p) || p.length !== 2) {
      throw new TypeError('each pair must be a 2-element array');
    }
    const a = num(p[0], 'pair[0]');
    const b = num(p[1], 'pair[1]');
    const d = a - b;
    sum += d * d;
  }
  return Math.sqrt(sum / (2 * pairs.length));
}

// Pure promotion gate. Returns {decision, delta, sigma, locked, reason}.
// decision: 'promote' | 'confirm' | 'discard'
export function evaluatePromotion({ champion, candidate, sigma, locked, config } = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  const champ = num(champion, 'champion');
  const cand = num(candidate, 'candidate');
  const s = sigma == null ? cfg.defaultNoiseBand : num(sigma, 'sigma');
  if (s < 0) throw new RangeError('sigma must be non-negative');
  const delta = cand - champ;
  const band = cfg.noiseMultiplier * s;
  if (delta > band) {
    return { decision: 'promote', delta, sigma: s, locked: !!locked, reason: 'above-noise-band' };
  }
  if (delta > 0) {
    return { decision: 'confirm', delta, sigma: s, locked: !!locked, reason: 'within-noise-band' };
  }
  return { decision: 'discard', delta, sigma: s, locked: !!locked, reason: 'non-improvement' };
}

// Resolve a confirmation rerun: both runs must improve over champion.
export function resolveConfirmation({ champion, first, second } = {}) {
  const champ = num(champion, 'champion');
  const a = num(first, 'first');
  const b = num(second, 'second');
  const promoted = a > champ && b > champ;
  return { promoted, nearMiss: !promoted };
}

// Normalise the JSON payload of an experiment record (or a direct publish call) before it can
// touch the gate. Malformed input is rejected here, so it never becomes a decision.
function normalizeExperiment(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('experiment must be an object');
  }
  const candidate = num(input.candidate, 'candidate');
  if (typeof input.axis !== 'string' || input.axis.length === 0) {
    throw new TypeError('axis must be a non-empty string');
  }
  if (typeof input.direction !== 'string' || input.direction.length === 0) {
    throw new TypeError('direction must be a non-empty string');
  }
  const confirmValue = input.confirmValue === undefined ? undefined : num(input.confirmValue, 'confirmValue');
  return { candidate, axis: input.axis, direction: input.direction, confirmValue };
}

// Analyst direction ranking from experiment log entries.
// entry: {axis, direction, delta}
// Paper rules: mean absolute effect mu per (axis, direction); fewer than
// coldSampleThreshold samples is cold and receives an exploration bonus; mu < sigma is
// deprioritised; the queue is sorted by the resulting score. The bonus is a multiple of
// sigma (falling back to the conservative default band before calibration) so a warm
// above-noise direction is not buried under many cold, below-noise directions.
export function rankDirections(entries, { sigma, config } = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  const s = sigma == null ? cfg.defaultNoiseBand : num(sigma, 'sigma');
  if (s < 0) throw new RangeError('sigma must be non-negative');
  const groups = new Map();
  for (const e of entries) {
    if (!e || typeof e.axis !== 'string' || typeof e.direction !== 'string') {
      throw new TypeError('entry requires string axis and direction');
    }
    const d = num(e.delta, 'entry.delta');
    const key = `${e.axis}\u0000${e.direction}`;
    if (!groups.has(key)) groups.set(key, { axis: e.axis, direction: e.direction, effects: [] });
    groups.get(key).effects.push(Math.abs(d));
  }
  const out = [];
  for (const g of groups.values()) {
    const n = g.effects.length;
    const mean = g.effects.reduce((a, b) => a + b, 0) / n;
    const cold = n < cfg.coldSampleThreshold;
    const belowNoise = mean < s;
    let score = mean;
    if (cold) score += cfg.coldBonus * s;
    if (belowNoise) score *= cfg.lowEffectPenalty;
    out.push({ axis: g.axis, direction: g.direction, samples: n, meanEffect: mean, cold, belowNoise, score });
  }
  out.sort((a, b) => b.score - a.score || a.axis.localeCompare(b.axis) || a.direction.localeCompare(b.direction));
  return out;
}

// Stateful gate used by the DSH service. `deps.appendPluginRecord` is the native host commit
// function; the gate only uses it when a caller publishes a supported extension record.
export function createGate(config = {}, deps = {}) {
  const cfg = { ...DEFAULTS, ...config };
  const appendRecord = deps.appendPluginRecord;
  if (appendRecord != null && typeof appendRecord !== 'function') {
    throw new TypeError('appendPluginRecord dependency must be a function');
  }
  const state = {
    champion: null,
    sigma: null,
    locked: false,
    pairs: [],
    log: [],
    nearMisses: [],
    decisions: [],
    lastResult: null,
  };

  // Sequence numbers already folded into the state, per Session. The publisher and the global
  // session/event observer both see the same commit (the host publishes synchronously), so this
  // bookkeeping keeps the fold exactly-once instead of applying a record twice.
  const applied = new WeakMap();
  let publishing = false;

  function appliedSeqs(session) {
    let set = applied.get(session);
    if (!set) {
      set = new Set();
      applied.set(session, set);
    }
    return set;
  }

  function isApplied(session, seq) {
    return appliedSeqs(session).has(seq);
  }

  function recordPair(a, b) {
    state.pairs.push([num(a, 'pair.a'), num(b, 'pair.b')]);
    if (!state.locked && state.pairs.length >= cfg.minPairsToEstimate) {
      state.sigma = pooledNoise(state.pairs);
    }
    if (!state.locked && state.pairs.length >= cfg.pairsToLock) {
      state.locked = true;
    }
  }

  function setChampion(value) {
    state.champion = num(value, 'champion');
  }

  function submit({ candidate, axis, direction, confirmValue } = {}) {
    if (state.champion == null) throw new Error('champion not set');
    const cand = num(candidate, 'candidate');
    const res = evaluatePromotion({
      champion: state.champion,
      candidate: cand,
      sigma: state.sigma,
      locked: state.locked,
      config: cfg,
    });
    let final = res.decision;
    let nearMiss = false;
    let reason = res.reason;
    if (res.decision === 'confirm') {
      if (confirmValue == null) {
        // caller must rerun with a second seed; record pending decision
        const pending = { ...res, axis, direction, pending: true };
        state.decisions.push(pending);
        state.lastResult = pending;
        return pending;
      }
      const second = num(confirmValue, 'confirmValue');
      recordPair(cand, second);
      const r = resolveConfirmation({ champion: state.champion, first: cand, second });
      final = r.promoted ? 'promote' : 'discard';
      nearMiss = r.nearMiss;
      // The rerun decides the outcome, so report the confirmation verdict rather than the
      // provisional within-band reason.
      reason = r.promoted ? 'confirmed-both-seeds' : 'confirmation-failed';
      if (nearMiss) state.nearMisses.push({ candidate: cand, second, axis, direction });
    }
    const delta = cand - state.champion;
    state.log.push({ axis, direction, delta, decision: final, nearMiss, reason });
    if (final === 'promote') state.champion = cand;
    const rec = { decision: final, delta, sigma: state.sigma, locked: state.locked, nearMiss, reason, axis, direction };
    state.decisions.push(rec);
    state.lastResult = rec;
    return rec;
  }

  // Apply one validated record payload to the queryable state. Fold and degraded publish share
  // this path so both advance the gate exactly once per received record.
  function applyPayload(type, normalized) {
    if (type === RECORD_CHAMPION) {
      state.champion = normalized.value;
      return normalized.value;
    }
    const result = submit(normalized);
    state.lastResult = result;
    return result;
  }

  // Fold one committed extension record into the gate state. Validation happens before the
  // sequence number is marked, so a rejected record changes neither the log nor the champion.
  function foldRecord(session, seq, type, data) {
    const payload = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    const normalized = type === RECORD_CHAMPION
      ? { value: num(payload.value, 'champion.value') }
      : normalizeExperiment(payload);
    if (isApplied(session, seq)) return null;
    appliedSeqs(session).add(seq);
    return applyPayload(type, normalized);
  }

  // Consume a record observed on any real Session. The publisher calls this itself after its
  // own commit, so the observer path is only the fallback for records committed elsewhere.
  function consumeRecord(session, event) {
    if (publishing) return null;
    if (!event || event.ignorable !== true) return null;
    if (event.type !== RECORD_CHAMPION && event.type !== RECORD_EXPERIMENT) return null;
    if (typeof event.seq !== 'number' || !Number.isFinite(event.seq)) return null;
    try {
      return foldRecord(session, event.seq, event.type, event.data);
    } catch {
      // A malformed foreign record must leave the queryable state untouched.
      return null;
    }
  }

  // A Session can outlive its store attachment: the host may still hold the object after the
  // task turn closed. Such a session refuses further appends, so the record cannot be persisted;
  // the gate still consumes the feedback once instead of dropping it or failing the publisher.
  const DETACHED_SESSION = 'cannot append outside a SessionStore';

  function commitRecord(session, type, data) {
    if (!session || typeof session !== 'object' || typeof session.id !== 'string' || session.id.length === 0) {
      throw new TypeError('publish requires a real DSH Session');
    }
    if (typeof appendRecord !== 'function') {
      throw new Error('publish requires the host Session API: apply() injects appendPluginRecord');
    }
    publishing = true;
    let seq;
    try {
      seq = appendRecord(session, type, data);
    } catch (error) {
      if (error instanceof Error && error.message.includes(DETACHED_SESSION)) return null;
      throw error;
    } finally {
      publishing = false;
    }
    if (typeof seq !== 'number' || !Number.isFinite(seq)) {
      throw new Error('appendPluginRecord must return the committed record sequence number');
    }
    return seq;
  }

  function publishChampion(session, value) {
    const v = num(value, 'champion');
    const seq = commitRecord(session, RECORD_CHAMPION, { value: v });
    if (seq === null) return applyPayload(RECORD_CHAMPION, { value: v });
    return foldRecord(session, seq, RECORD_CHAMPION, { value: v });
  }

  function publishExperiment(session, input) {
    const normalized = normalizeExperiment(input);
    // The gate has no verdict without an incumbent; reject before anything is committed so an
    // unusable experiment never leaves a stray record behind.
    if (state.champion == null) throw new Error('champion not set');
    const data = { candidate: normalized.candidate, axis: normalized.axis, direction: normalized.direction };
    if (normalized.confirmValue !== undefined) data.confirmValue = normalized.confirmValue;
    const seq = commitRecord(session, RECORD_EXPERIMENT, data);
    if (seq === null) return applyPayload(RECORD_EXPERIMENT, normalized);
    return foldRecord(session, seq, RECORD_EXPERIMENT, data);
  }

  function snapshot() {
    return {
      champion: state.champion,
      sigma: state.sigma,
      locked: state.locked,
      pairs: state.pairs.length,
      nearMisses: state.nearMisses.slice(),
      decisions: state.decisions.slice(),
      log: state.log.slice(),
    };
  }

  function rankedDirections() {
    return rankDirections(state.log, { sigma: state.sigma, config: cfg });
  }

  return {
    setChampion,
    submit,
    snapshot,
    rankedDirections,
    recordPair,
    publishChampion,
    publishExperiment,
    consumeRecord,
    config: cfg,
  };
}

export async function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('apply requires a DSH context with provide()');
  }
  if (!ctx.loader || typeof ctx.loader.import !== 'function') {
    throw new TypeError('apply requires the host loader to import the native Session API');
  }
  // Persistence goes through the host's own appendPluginRecord. Loading it from the profile
  // loader keeps the pinned host version and adds no dependency of our own; the commit marks the
  // record ignorable, so readers that do not know it can skip it.
  const hostSession = await ctx.loader.import('@deepseek-ai/dsh-session');
  const appendPluginRecord = hostSession && hostSession.appendPluginRecord;
  if (typeof appendPluginRecord !== 'function') {
    throw new TypeError('@deepseek-ai/dsh-session must export appendPluginRecord');
  }

  const gate = createGate(config, { appendPluginRecord });
  const service = {
    setChampion: gate.setChampion,
    submit: gate.submit,
    snapshot: gate.snapshot,
    rankedDirections: gate.rankedDirections,
    recordPair: gate.recordPair,
    publishChampion: gate.publishChampion,
    publishExperiment: gate.publishExperiment,
  };
  ctx.provide('autoscientistsEvalGate', service);

  if (typeof ctx.on === 'function') {
    // Agent sessions derive from the app root context, so the observer must be global to
    // receive their session/event notifications. It folds the same ignorable `plugin:` records
    // the publishers commit (exactly once per record); it never drives a turn, injects context
    // or reacts to unrelated events.
    ctx.on('session/event', (session, event) => {
      gate.consumeRecord(session, event);
    }, { global: true });
  }
  // Cordis treats a plugin's resolved value as a dispose effect: the service is published
  // through provide() above, so apply must resolve to nothing.
}