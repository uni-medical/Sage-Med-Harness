// LOCKED: false
import { randomUUID } from 'node:crypto';

const PLUGIN_NAME = 'medguards-arbiter-context';
const PREFIX = 'medguardsArbiter';
const CONTEXT_NAME = `${PREFIX}.arbitration`;
const SERVICE_KEY = `${PREFIX}Context`;

const STAGES = new Set(['detection', 'localization', 'correction']);
const SIGNAL_KEYS = new Set(['detectionConfidence', 'detectionReasoning', 'localizationReasoning', 'localizationConfidence']);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function normalizeConfidence(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || Number.isNaN(value) || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  if (value < 0 || value > 1) {
    throw new RangeError(`${label} must be within [0, 1]`);
  }
  return value;
}

function normalizeCandidate(raw, index) {
  if (!isPlainObject(raw)) {
    throw new TypeError(`candidate[${index}] must be an object`);
  }
  const agentId = assertNonEmptyString(raw.agentId, `candidate[${index}].agentId`);
  const result = assertNonEmptyString(raw.result, `candidate[${index}].result`);
  const reasoning = raw.reasoning === undefined || raw.reasoning === null
    ? ''
    : assertNonEmptyString(raw.reasoning, `candidate[${index}].reasoning`);
  const confidence = normalizeConfidence(raw.confidence, `candidate[${index}].confidence`);
  return { agentId, result, reasoning, confidence };
}

function normalizeSignals(raw) {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) throw new TypeError('signals must be an object');
  const out = {};
  for (const key of Object.keys(raw)) {
    if (!SIGNAL_KEYS.has(key)) {
      throw new TypeError(`unknown signal key: ${key}`);
    }
    const v = raw[key];
    if (typeof v !== 'boolean') {
      throw new TypeError(`signal ${key} must be a boolean`);
    }
    out[key] = v;
  }
  return out;
}

const DEFAULT_SIGNALS = Object.freeze({
  detectionConfidence: true,
  detectionReasoning: true,
  localizationReasoning: true,
  localizationConfidence: false,
});

function resolveSignals(overrides) {
  return { ...DEFAULT_SIGNALS, ...normalizeSignals(overrides) };
}

function signalEnabledForStage(stage, signals) {
  if (stage === 'detection') {
    return { confidence: signals.detectionConfidence, reasoning: signals.detectionReasoning };
  }
  if (stage === 'localization') {
    return { confidence: signals.localizationConfidence, reasoning: signals.localizationReasoning };
  }
  return { confidence: false, reasoning: false };
}

function formatConfidence(confidence) {
  if (confidence === null) return 'n/a';
  return confidence.toFixed(2);
}

function renderCandidate(candidate, index, include) {
  const lines = [];
  lines.push(`Candidate ${index + 1} (agent: ${candidate.agentId})`);
  lines.push(`  result: ${candidate.result}`);
  if (include.reasoning) {
    lines.push(`  reasoning: ${candidate.reasoning.length > 0 ? candidate.reasoning : '(none provided)'}`);
  }
  if (include.confidence) {
    lines.push(`  confidence: ${formatConfidence(candidate.confidence)}`);
  }
  return lines.join('\n');
}

/**
 * Pure function: build the arbitration prompt context string.
 * Returns '' when there is nothing to assemble (no candidates).
 */
export function buildArbitrationContext(input) {
  if (!isPlainObject(input)) throw new TypeError('input must be an object');
  const stage = assertNonEmptyString(input.stage, 'stage');
  if (!STAGES.has(stage)) throw new RangeError(`unsupported stage: ${stage}`);
  const sourceText = assertNonEmptyString(input.sourceText, 'sourceText');
  if (!Array.isArray(input.candidates)) throw new TypeError('candidates must be an array');
  if (input.candidates.length === 0) return '';
  const candidates = input.candidates.map(normalizeCandidate);
  const signals = resolveSignals(input.signals);
  const include = signalEnabledForStage(stage, signals);

  const parts = [];
  parts.push(`[MedGuards arbitration context | stage=${stage}]`);
  parts.push('Original clinical text:');
  parts.push(sourceText);
  parts.push('');
  parts.push('Candidate agent outputs:');
  candidates.forEach((c, i) => {
    parts.push(renderCandidate(c, i, include));
  });
  parts.push('');
  parts.push('Use the candidate results, reasoning traces and confidence scores above as in-context demonstrations to reach a single arbitrated decision.');
  return parts.join('\n');
}

/**
 * Pure function: summarize which signals were injected for a stage.
 */
export function describeInjectedSignals(stage, signals) {
  if (!STAGES.has(stage)) throw new RangeError(`unsupported stage: ${stage}`);
  const resolved = resolveSignals(signals);
  const include = signalEnabledForStage(stage, resolved);
  return { stage, confidence: include.confidence, reasoning: include.reasoning };
}

function createStore() {
  return {
    stage: 'detection',
    sourceText: '',
    candidates: [],
    signals: { ...DEFAULT_SIGNALS },
    revision: 0,
  };
}

function snapshot(store) {
  return {
    stage: store.stage,
    sourceText: store.sourceText,
    candidates: store.candidates.map((c) => ({ ...c })),
    signals: { ...store.signals },
    revision: store.revision,
  };
}

function renderFromStore(store) {
  if (store.candidates.length === 0 || store.sourceText.length === 0) return '';
  return buildArbitrationContext({
    stage: store.stage,
    sourceText: store.sourceText,
    candidates: store.candidates,
    signals: store.signals,
  });
}

export const name = PLUGIN_NAME;
export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!isPlainObject(config)) throw new TypeError('config must be an object');

  const initialSignals = resolveSignals(config.signals);
  const store = createStore();
  store.signals = initialSignals;

  const service = {
    setStage(stage) {
      if (!STAGES.has(stage)) throw new RangeError(`unsupported stage: ${stage}`);
      store.stage = stage;
      store.revision += 1;
    },
    setSourceText(text) {
      store.sourceText = assertNonEmptyString(text, 'sourceText');
      store.revision += 1;
    },
    setCandidates(list) {
      if (!Array.isArray(list)) throw new TypeError('candidates must be an array');
      store.candidates = list.map(normalizeCandidate);
      store.revision += 1;
    },
    setSignals(signals) {
      store.signals = resolveSignals(signals);
      store.revision += 1;
    },
    reset() {
      store.stage = 'detection';
      store.sourceText = '';
      store.candidates = [];
      store.signals = { ...initialSignals };
      store.revision += 1;
    },
    snapshot() {
      return snapshot(store);
    },
    render() {
      return renderFromStore(store);
    },
  };

  ctx.provide(SERVICE_KEY, service);

  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: 40,
    text: () => renderFromStore(store),
  });

  return service;
}

export default { name, inject, apply };
