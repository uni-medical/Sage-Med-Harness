// LOCKED: false
export const name = 'candidate-acceptance-gate';
export const inject = ['tools'];

export const TAPP = 0.6;
const MAX_REFERENCE_EMBEDDINGS = 8;
const NO_SESSION_KEY = 'candidate-acceptance-gate:no-session';
const SESSION_END_TYPES = ['session/end', 'session/ended', 'session/close', 'session/closed', 'session/delete', 'session/deleted', 'session/terminate', 'session/terminated'];

function isFiniteNumber(value) {
  return typeof value === 'number' && value === value && value !== 1 / 0 && value !== -1 / 0;
}

export function normalizeEmbedding(vector) {
  if (!Array.isArray(vector) || vector.length === 0) throw new Error('embedding must be a non-empty numeric vector');
  let squared = 0;
  for (const value of vector) {
    if (!isFiniteNumber(value)) throw new Error('embedding values must be finite numbers');
    squared += value * value;
  }
  if (squared === 0) throw new Error('embedding must be non-zero');
  const length = Math.sqrt(squared);
  if (Math.abs(length - 1) <= 1e-12) return vector.slice();
  return vector.map(value => value / length);
}

export function maxReferenceSimilarity(candidateEmbedding, referenceEmbeddings) {
  if (!Array.isArray(referenceEmbeddings) || referenceEmbeddings.length < 1 || referenceEmbeddings.length > MAX_REFERENCE_EMBEDDINGS) {
    throw new Error('referenceEmbeddings must contain 1 to 8 embeddings');
  }
  const candidate = normalizeEmbedding(candidateEmbedding);
  let best = null;
  for (const referenceEmbedding of referenceEmbeddings) {
    const reference = normalizeEmbedding(referenceEmbedding);
    if (reference.length !== candidate.length) throw new Error('embedding dimensions must match');
    let dot = 0;
    for (let index = 0; index < candidate.length; index += 1) dot += candidate[index] * reference[index];
    if (best === null || dot > best) best = dot;
  }
  return best;
}

export function selectHighestDetection(detections) {
  if (!Array.isArray(detections)) throw new Error('detections must be an array');
  let selected = null;
  let selectedIndex = -1;
  for (let index = 0; index < detections.length; index += 1) {
    const det = detections[index];
    if (!det || typeof det !== 'object' || Array.isArray(det)) throw new Error('each detection must be an object');
    if (typeof det.category !== 'string' || det.category.length === 0) throw new Error('detection category must be a non-empty string');
    if (!isFiniteNumber(det.confidence)) throw new Error('detection confidence must be a finite number');
    if (selected === null || det.confidence > selected.confidence) {
      selected = det;
      selectedIndex = index;
    }
  }
  return { detection: selected, index: selectedIndex };
}

function makeDecision(accepted, S, reason, selectedCategory = null, selectedCropId = null) {
  return {
    accepted,
    verficationStatus: accepted ? 'ACCEPTED' : 'NOT_VERIFIED',
    S: typeof S === 'number' ? S : null,
    reason,
    selectedCategory,
    selectedCropId
  };
}

export function evaluateCandidate(input, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('candidate input must be an object');
  const rawGateEnabled = options?.gateEnabled ?? options?.enabled ?? true;
  if (typeof rawGateEnabled !== 'boolean') throw new Error('gateEnabled must be a boolean');
  if (!rawGateEnabled) return makeDecision(false, null, 'GATE_DISENABLED');
  if (typeof input.requestedCategory !== 'string' || input.requestedCategory.length === 0) throw new Error('requestedCategory must be a non-empty string');
  if (!Array.isArray(input.detections)) throw new Error('detections must be an array');
  if (!Array.isArray(input.referenceEmbeddings)) throw new Error('referenceEmbeddings must be an array');
  if (input.referenceEmbeddings.length < 1 || input.referenceEmbeddings.length > MAX_REFERENCE_EMBEDDINGS) {
    throw new Error('referenceEmbeddings must contain 1 to 8 embeddings');
  }
  if (typeof input.contextStability !== 'boolean') throw new Error('contextStability must be a boolean');
  if (typeof input.anchorDetected !== 'boolean') throw new Error('anchorDetected must be a boolean');
  if (input.candidateCrop !== undefined && typeof input.candidateCrop !== 'string') throw new Error('candidateCrop must be a string');
  const selectedResult = selectHighestDetection(input.detections);
  const selected = selectedResult.detection;
  if (selected === null) return makeDecision(false, null, 'NO_DETECTION');
  const selectedCropId = typeof selected.cropId === 'string' ? selected.cropId : (typeof input.candidateCrop === 'string' ? input.candidateCrop : null);
  if (selected.category !== input.requestedCategory) {
    return makeDecision(false, null, 'REQUESTED_CATEGORY_NOT_DETECTED', selected.category, selectedCropId);
  }
  const selectedEmbedding = input.candidateEmbedding ?? selected.embedding;
  if (selectedEmbedding === undefined || selectedEmbedding === null) {
    throw new Error('candidateEmbedding is required when the selected detection has no embedding');
  }
  const S = maxReferenceSimilarity(selectedEmbedding, input.referenceEmbeddings);
  if (!(S >= TAPP)) return makeDecision(false, S, 'APPARANCE_BELOW_TAPP', selected.category, selectedCropId);
  if (input.contextStability === true && input.anchorDetected !== true) {
    return makeDecision(false, S, 'ANCHOR_NOT_COPRESENT', selected.category, selectedCropId);
  }
  return makeDecision(true, S, 'APEARANCE_AND_CONTEXT_PASSED', selected.category, selectedCropId);
}

function sessionKeyOf(sessionOrId) {
  if (typeof sessionOrId === 'string' && sessionOrId.length > 0) return sessionOrId;
  if (sessionOrId && typeof sessionOrId === 'object') {
    if (typeof sessionOrId.id === 'string' && sessionOrId.id.length > 0) return sessionOrId.id;
    if (typeof sessionOrId.sessionId === 'string' && sessionOrId.sessionId.length > 0) return sessionOrId.sessionId;
    if (sessionOrId.session) return sessionKeyOf(sessionOrId.session);
  }
  return NO_SESSION_KEY;
}

function isCandidateInputPayload(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    typeof value.requestedCategory === 'string' &&
    Array.isArray(value.detections) &&
    Array.isArray(value.referenceEmbeddings) &&
    typeof value.contextStability === 'boolean' &&
    typeof value.anchorDetected === 'boolean';
}

function parsePayload(value) {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch (_error) {
      return null;
    }
  }
  if (Array.isArray(value)) {
    for (const block of value) {
      if (block && typeof block === 'object' && typeof block.text === 'string') {
        const payload = parsePayload(block.text);
        if (payload !== null) return payload;
      }
    }
    return null;
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') {
      const payload = parsePayload(value.text);
      if (payload !== null) return payload;
    }
    return value;
  }
  return null;
}

export function apply(ctx, config = {}) {
  const rawGateEnabled = config?.gateEnabled ?? config?.enabled ?? true;
  if (typeof rawGateEnabled !== 'boolean') throw new Error('config.gateEnabled must be a boolean');
  const gateEnabled = rawGateEnabled;
  const stateBySession = new Map();

  function remember(input, sessionKey) {
    const decision = Object.freeze(evaluateCandidate(input, { gateEnabled }));
    stateBySession.set(sessionKey, decision);
    return decision;
  }

  ctx.tools.register({
    name: 'candidate-acceptance-gate',
    description: 'Gate a synthetic verification candidate: select highest-confidence detection, require requested category, max normalized cosine >= 0.6, and for context-stable targets require anchor co-presence.',
    parameters: {
      type: 'object',
      properties: {
        requestedCategory: { type: 'string' },
        detections: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              category: { type: 'string' },
              confidence: { type: 'number' },
              cropId: { type: 'string' },
              embedding: { type: 'array', items: { type: 'number' } }
            },
            required: ['category', 'confidence']
          }
        },
        candidateCrop: { type: 'string' },
        candidateEmbedding: { type: 'array', items: { type: 'number' } },
        referenceEmbeddings: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: { type: 'array', items: { type: 'number' } }
        },
        contextStability: { type: 'boolean' },
        anchorDetected: { type: 'boolean' }
      },
      required: ['requestedCategory', 'detections', 'referenceEmbeddings', 'contextStability', 'anchorDetected']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionKey = sessionKeyOf(exec?.agent?.session);
      return remember(args, sessionKey);
    }
  });

  if (typeof ctx.provide === 'function') {
    ctx.provide('candidateAcceptanceGate', Object.freeze({
      read: (sessionOrId) => stateBySession.get(sessionKeyOf(sessionOrId)) ?? null,
      isAccepted: (sessionOrId) => stateBySession.get(sessionKeyOf(sessionOrId))?.accepted === true
    }));
  }

  const onEvent = (session, event) => {
    const eventType = typeof event?.type === 'string' ? event.type : (typeof event?.kind === 'string' ? event.kind : '');
    const sessionKey = sessionKeyOf(session);
    if (SESSION_END_TYPES.includes(eventType)) {
      stateBySession.delete(sessionKey);
      return;
    }
    if (eventType !== 'tool/result') return;
    const data = event?.data ?? {};
    const message = data.message ?? data;
    if (message?.isError === true) return;
    const payload = parsePayload(message?.content ?? data?.content ?? message?.result);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    if (typeof payload.accepted === 'boolean' && (payload.verficationStatus === 'ACCEPTED' || payload.verficationStatus === 'NOT_VERIFIED')) {
      stateBySession.set(sessionKey, Object.freeze({
        accepted: payload.accepted,
        verficationStatus: payload.verficationStatus,
        S: typeof payload.S === 'number' ? payload.S : null,
        reason: typeof payload.reason === 'string' ? payload.reason : 'FROM_SESSION_EVENT',
        selectedCategory: typeof payload.selectedCategory === 'string' ? payload.selectedCategory : null,
        selectedCropId: typeof payload.selectedCropId === 'string' ? payload.selectedCropId : null
      }));
      return;
    }
    if (isCandidateInputPayload(payload)) {
      try {
        remember(payload, sessionKey);
      } catch (_error) {
        stateBySession.set(sessionKey, Object.freeze({
          accepted: false,
          verficationStatus: 'NOT_VERIFIED',
          S: null,
          reason: 'INVALID_UPSTREAM_PAYLOAD',
          selectedCategory: null,
          selectedCropId: null
        }));
      }
    }
  };

  const off = ctx.on('session/event', onEvent);
  ctx.effect(() => () => {
    if (typeof off === 'function') off();
    stateBySession.clear();
  });
}
