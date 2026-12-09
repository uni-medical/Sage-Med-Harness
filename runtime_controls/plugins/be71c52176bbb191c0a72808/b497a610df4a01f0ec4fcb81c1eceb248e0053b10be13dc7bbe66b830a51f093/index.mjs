// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'medlog-context-snapshot';
export const inject = ['systemPrompt'];

/** Name of the plugin-prefixed, model-visible prompt context. */
export const CONTEXT_NAME = 'medlog-context-snapshot';

/** Name under which the recorder service is provided to the host context. */
export const SERVICE_NAME = 'medlogContextSnapshot';

export const CAPTURE_POLICIES = Object.freeze([
  'continuous',
  'random',
  'risk-triggered',
  'enhanced',
]);

export const ARTIFACT_KINDS = Object.freeze([
  'retrieval',
  'reasoning-trace',
  'agent-trace',
  'uncertainty',
  'attribution',
  'model-state',
  'memory-snapshot',
]);

const LARGE_INPUT_KINDS = Object.freeze(['imaging', 'genomic', 'waveform', 'video', 'audio']);

/**
 * Characters of the admitted user text kept by the automatic per-inference
 * capture. The snapshot store must stay bounded, and the rendered summary is
 * injected into every later request, so the captured prompt is truncated.
 */
const AUTO_CAPTURE_PROMPT_LIMIT = 280;

/** Bound of the per-step dedupe window (`session|turn|step`). */
const AUTO_CAPTURE_KEYS_LIMIT = 512;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function truncateText(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

/** Concatenate the text blocks of one model-visible message content. */
function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** The newest admitted user-authored text, or '' when the step claims none. */
function latestUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!isPlainObject(message)) continue;
    const source = message.source;
    if (!isPlainObject(source) || source.kind !== 'user') continue;
    const text = messageText(message.content);
    if (text.trim() !== '') return text;
  }
  return '';
}

/** Stable `provider/model` label for the inference's model instance. */
function modelInstanceOf(selection) {
  const provider = isPlainObject(selection) && typeof selection.provider === 'string' && selection.provider.trim() !== ''
    ? selection.provider
    : 'unknown-provider';
  const model = isPlainObject(selection) && typeof selection.model === 'string' && selection.model.trim() !== ''
    ? selection.model
    : 'unknown-model';
  return `${provider}/${model}`;
}

function sessionIdOf(agent) {
  const id = isPlainObject(agent) && isPlainObject(agent.session) ? agent.session.id : undefined;
  return typeof id === 'string' && id.trim() !== '' ? id : 'unknown-session';
}

/**
 * Build the descriptor for one automatic per-inference snapshot from the host
 * `agent/pre-step` payload. Only text the host admitted for this inference is
 * kept, and only as a truncated prompt input; the rest of the mechanism's
 * artifact kinds are supplied by callers through `record()`. Pure function.
 */
export function buildInferenceDescriptor(payload, eventId) {
  if (!isPlainObject(payload)) {
    throw new TypeError('pre-step payload must be a plain object');
  }
  const selection = isPlainObject(payload.modelSelection) ? payload.modelSelection : {};
  const prompt = latestUserText(payload.messages);
  const descriptor = {
    eventId: assertNonEmptyString(eventId, 'eventId'),
    modelInstance: modelInstanceOf(selection),
    inputs: prompt === '' ? [] : [{ kind: 'prompt', text: truncateText(prompt, AUTO_CAPTURE_PROMPT_LIMIT) }],
    artifacts: [
      {
        kind: 'agent-trace',
        value: { sessionId: sessionIdOf(payload.agent), turn: payload.turn, step: payload.step },
      },
      {
        kind: 'model-state',
        value: {
          provider: modelInstanceOf(selection).split('/')[0],
          model: isPlainObject(selection) && typeof selection.model === 'string' ? selection.model : null,
          reasoningEffort: isPlainObject(selection) && typeof selection.reasoningEffort === 'string'
            ? selection.reasoningEffort
            : null,
        },
      },
    ],
  };
  const agentId = isPlainObject(payload.agent) ? payload.agent.id : undefined;
  if (typeof agentId === 'string' && agentId.trim() !== '') descriptor.runId = agentId;
  return descriptor;
}

/**
 * Normalize plugin config. Pure function.
 */
export function normalizeConfig(config = {}) {
  if (!isPlainObject(config)) {
    throw new TypeError('config must be a plain object');
  }
  const policy = config.policy === undefined ? 'continuous' : config.policy;
  if (!CAPTURE_POLICIES.includes(policy)) {
    throw new RangeError(`policy must be one of ${CAPTURE_POLICIES.join(', ')}`);
  }
  const sampleRate = config.sampleRate === undefined ? 0.1 : config.sampleRate;
  if (typeof sampleRate !== 'number' || Number.isNaN(sampleRate) || sampleRate < 0 || sampleRate > 1) {
    throw new RangeError('sampleRate must be a number in [0, 1]');
  }
  const riskThreshold = config.riskThreshold === undefined ? 0.5 : config.riskThreshold;
  if (typeof riskThreshold !== 'number' || Number.isNaN(riskThreshold) || riskThreshold < 0 || riskThreshold > 1) {
    throw new RangeError('riskThreshold must be a number in [0, 1]');
  }
  const maxSnapshots = config.maxSnapshots === undefined ? 50 : config.maxSnapshots;
  if (!Number.isInteger(maxSnapshots) || maxSnapshots < 1) {
    throw new RangeError('maxSnapshots must be a positive integer');
  }
  const enhanced = config.enhanced === undefined ? false : config.enhanced;
  if (typeof enhanced !== 'boolean') {
    throw new TypeError('enhanced must be a boolean');
  }
  const random = config.random === undefined ? Math.random : config.random;
  if (typeof random !== 'function') {
    throw new TypeError('random must be a function');
  }
  return { policy, sampleRate, riskThreshold, maxSnapshots, enhanced, random };
}

/**
 * Decide whether a capture should occur for this invocation. Pure function.
 * Returns { capture: boolean, reason: string }.
 */
export function decideCapture(config, signal = {}) {
  const cfg = normalizeConfig(config);
  if (!isPlainObject(signal)) {
    throw new TypeError('signal must be a plain object');
  }
  if (cfg.enhanced) {
    return { capture: true, reason: 'enhanced-tracing' };
  }
  switch (cfg.policy) {
    case 'continuous':
      return { capture: true, reason: 'continuous' };
    case 'random': {
      const draw = cfg.random();
      if (typeof draw !== 'number' || Number.isNaN(draw)) {
        throw new TypeError('random() must return a number');
      }
      return draw < cfg.sampleRate
        ? { capture: true, reason: 'random-sampled' }
        : { capture: false, reason: 'random-skipped' };
    }
    case 'risk-triggered': {
      const risk = signal.riskScore;
      if (risk === undefined || risk === null) {
        return { capture: false, reason: 'risk-missing' };
      }
      if (typeof risk !== 'number' || Number.isNaN(risk)) {
        throw new TypeError('signal.riskScore must be a number when provided');
      }
      return risk >= cfg.riskThreshold
        ? { capture: true, reason: 'risk-triggered' }
        : { capture: false, reason: 'risk-below-threshold' };
    }
    case 'enhanced':
      return { capture: true, reason: 'enhanced-tracing' };
    default:
      throw new RangeError(`unsupported policy: ${cfg.policy}`);
  }
}

/**
 * Convert a large input descriptor into a stable reference. Pure function.
 * Non-large inputs are returned unchanged (shallow copy).
 */
export function referenceLargeInput(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('input must be a plain object');
  }
  const kind = input.kind;
  if (typeof kind !== 'string' || kind.trim() === '') {
    throw new TypeError('input.kind must be a non-empty string');
  }
  if (LARGE_INPUT_KINDS.includes(kind)) {
    const ref = assertNonEmptyString(input.ref, 'input.ref for large input kinds');
    return { kind, ref, referenced: true };
  }
  return { ...input, referenced: false };
}

/**
 * Build a snapshot record from an invocation descriptor. Pure function.
 * Does not mutate the input.
 */
export function buildSnapshot(descriptor, options = {}) {
  if (!isPlainObject(descriptor)) {
    throw new TypeError('descriptor must be a plain object');
  }
  const eventId = descriptor.eventId === undefined ? randomUUID() : assertNonEmptyString(descriptor.eventId, 'descriptor.eventId');
  const modelInstance = assertNonEmptyString(descriptor.modelInstance, 'descriptor.modelInstance');
  const artifacts = descriptor.artifacts === undefined ? [] : descriptor.artifacts;
  if (!Array.isArray(artifacts)) {
    throw new TypeError('descriptor.artifacts must be an array');
  }
  const normalizedArtifacts = artifacts.map((artifact, index) => {
    if (!isPlainObject(artifact)) {
      throw new TypeError(`descriptor.artifacts[${index}] must be a plain object`);
    }
    const kind = assertNonEmptyString(artifact.kind, `descriptor.artifacts[${index}].kind`);
    if (!ARTIFACT_KINDS.includes(kind)) {
      throw new RangeError(`descriptor.artifacts[${index}].kind must be one of ${ARTIFACT_KINDS.join(', ')}`);
    }
    return { kind, value: artifact.value === undefined ? null : artifact.value };
  });
  const inputs = descriptor.inputs === undefined ? [] : descriptor.inputs;
  if (!Array.isArray(inputs)) {
    throw new TypeError('descriptor.inputs must be an array');
  }
  const normalizedInputs = inputs.map((input, index) => {
    try {
      return referenceLargeInput(input);
    } catch (error) {
      throw new TypeError(`descriptor.inputs[${index}]: ${error.message}`);
    }
  });
  const captureReason = options.captureReason === undefined ? 'unspecified' : assertNonEmptyString(options.captureReason, 'options.captureReason');
  return {
    eventId,
    runId: descriptor.runId === undefined ? null : assertNonEmptyString(descriptor.runId, 'descriptor.runId'),
    parentEventId: descriptor.parentEventId === undefined ? null : assertNonEmptyString(descriptor.parentEventId, 'descriptor.parentEventId'),
    modelInstance,
    captureReason,
    inputs: normalizedInputs,
    artifacts: normalizedArtifacts,
    recordedAt: options.now === undefined ? new Date().toISOString() : assertNonEmptyString(options.now, 'options.now'),
  };
}

/**
 * Summarize a snapshot into a short human-readable line. Pure function.
 */
export function summarizeSnapshot(snapshot) {
  if (!isPlainObject(snapshot)) {
    throw new TypeError('snapshot must be a plain object');
  }
  const kinds = Array.isArray(snapshot.artifacts) ? snapshot.artifacts.map((a) => a.kind) : [];
  const uniqueKinds = [...new Set(kinds)];
  const referenced = Array.isArray(snapshot.inputs) ? snapshot.inputs.filter((i) => i && i.referenced).length : 0;
  return [
    `event=${snapshot.eventId}`,
    `model=${snapshot.modelInstance}`,
    `reason=${snapshot.captureReason}`,
    `artifacts=[${uniqueKinds.join(',')}]`,
    `referencedInputs=${referenced}`,
  ].join(' ');
}

/**
 * Bounded ring buffer for snapshots. Pure data structure.
 */
export function createSnapshotStore(maxSnapshots) {
  if (!Number.isInteger(maxSnapshots) || maxSnapshots < 1) {
    throw new RangeError('maxSnapshots must be a positive integer');
  }
  const items = [];
  return {
    add(snapshot) {
      if (!isPlainObject(snapshot)) {
        throw new TypeError('snapshot must be a plain object');
      }
      items.push(snapshot);
      while (items.length > maxSnapshots) {
        items.shift();
      }
      return items.length;
    },
    list() {
      return items.slice();
    },
    size() {
      return items.length;
    },
    latest() {
      return items.length === 0 ? null : items[items.length - 1];
    },
  };
}

/**
 * Render the prompt context text for the current store state. Pure function.
 */
export function renderContextText(config, store) {
  const cfg = normalizeConfig(config);
  if (!store || typeof store.list !== 'function') {
    throw new TypeError('store must be a snapshot store');
  }
  const snapshots = store.list();
  const lines = [
    'MedLog context/memory snapshot recorder (extension, not a memory retrieval system).',
    `capture policy: ${cfg.policy}${cfg.enhanced ? ' (enhanced tracing active)' : ''}`,
    'automatic capture: one policy-gated snapshot per inference (agent/pre-step); further artifacts come from record().',
    `recorded snapshots: ${snapshots.length}/${cfg.maxSnapshots}`,
  ];
  if (snapshots.length === 0) {
    lines.push('no snapshots recorded yet in this session.');
  } else {
    lines.push('most recent snapshots:');
    for (const snapshot of snapshots.slice(-3)) {
      lines.push(`- ${summarizeSnapshot(snapshot)}`);
    }
  }
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config);
  const store = createSnapshotStore(cfg.maxSnapshots);
  /** Dedupe window so one inference step can never be captured twice. */
  const capturedSteps = new Set();
  let captureSeq = 0;

  const record = (descriptor, options = {}) => {
    const decision = decideCapture(cfg, options.signal || {});
    if (!decision.capture) {
      return { captured: false, reason: decision.reason };
    }
    const snapshot = buildSnapshot(descriptor, {
      captureReason: decision.reason,
      now: options.now,
    });
    store.add(snapshot);
    return { captured: true, reason: decision.reason, snapshot };
  };

  const service = {
    policy: cfg.policy,
    decide(signal) {
      return decideCapture(cfg, signal);
    },
    record,
    list() {
      return store.list();
    },
    latest() {
      return store.latest();
    },
    size() {
      return store.size();
    },
  };

  /**
   * Record the snapshot for one admitted inference. The capture policy decides;
   * a declined capture is not a failure and a capture error never reaches the
   * host turn.
   */
  function captureInference(payload, messages) {
    const key = `${sessionIdOf(payload.agent)}|${String(payload.turn)}|${String(payload.step)}`;
    if (capturedSteps.has(key)) return null;
    const decision = decideCapture(cfg, {});
    if (!decision.capture) {
      return { captured: false, reason: decision.reason };
    }
    captureSeq += 1;
    const shortSession = sessionIdOf(payload.agent).slice(0, 8);
    const eventId = `inference-${shortSession}-t${String(payload.turn)}s${String(payload.step)}-${captureSeq.toString(36)}`;
    const descriptor = buildInferenceDescriptor({ ...payload, messages }, eventId);
    const previous = store.latest();
    if (previous !== null && typeof previous.eventId === 'string' && previous.eventId !== '') {
      descriptor.parentEventId = previous.eventId;
    }
    const result = record(descriptor);
    capturedSteps.add(key);
    if (capturedSteps.size > AUTO_CAPTURE_KEYS_LIMIT) {
      capturedSteps.delete(capturedSteps.values().next().value);
    }
    return result;
  }

  ctx.provide(SERVICE_NAME, service);

  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: 900,
    text: () => renderContextText(cfg, store),
  });

  // The declared mechanism captures per inference, driven by the host's own
  // step admission — not by a caller invoking record(). The handler delegates
  // to the host decision first and never rewrites it (extension, not takeover).
  if (typeof ctx.on === 'function') {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next();
      if (!isPlainObject(decision) || decision.kind !== 'enter') return decision;
      if (payload && payload.signal && payload.signal.aborted) return decision;
      try {
        captureInference(payload, Array.isArray(decision.messages) ? decision.messages : payload.messages);
      } catch {
        // Recording must never veto or abort a real inference.
      }
      return decision;
    });
  }

  return service;
}