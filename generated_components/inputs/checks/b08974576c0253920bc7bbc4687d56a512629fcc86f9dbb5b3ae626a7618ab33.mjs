// Independent acceptance checks for candidate-acceptance-gate.
const GATE_TOOL = 'candidate-acceptance-gate';
const GATE_SERVICE = 'candidateAcceptanceGate';
const TAPP = 0.6;

function cos(a, b) {
  let da = 0, db = 0, dot = 0;
  for (let i = 0; i < a.length; i += 1) {
    da += a[i] * a[i];
    db += b[i] * b[i];
    dot += a[i] * b[i];
  }
  return dot / (Math.sqrt(da) * Math.sqrt(db));
}

function maxSim(candidate, references) {
  let best = -Infinity;
  for (const ref of references) {
    const s = cos(candidate, ref);
    if (s > best) best = s;
  }
  return best;
}

function selectTop(detections) {
  let selected = null;
  for (const det of detections) {
    if (selected === null || det.confidence > selected.confidence) selected = det;
  }
  return selected;
}

function expectedDecision(input, gateEnabled) {
  if (gateEnabled === false) return { accepted: false, status: 'NOT_VERIFIED' };
  const top = selectTop(input.detections);
  if (top === null) return { accepted: false, status: 'NOT_VERIFIED' };
  if (top.category !== input.requestedCategory) return { accepted: false, status: 'NOT_VERIFIED' };
  const emb = input.candidateEmbedding ?? top.embedding;
  const s = maxSim(emb, input.referenceEmbeddings);
  if (!(s >= TAPP)) return { accepted: false, status: 'NOT_VERIFIED', S: s };
  if (input.contextStability === true && input.anchorDetected !== true) {
    return { accepted: false, status: 'NOT_VERIFIED', S: s };
  }
  return { accepted: true, status: 'ACCEPTED', S: s };
}

function makeInput(requested, detections, refs, contextStability, anchorDetected, extra) {
  return {
    requestedCategory: requested,
    detections,
    referenceEmbeddings: refs,
    contextStability,
    anchorDetected,
    ...(extra || {})
  };
}

async function runGateTool(ctx, assert, args, agent) {
  const callId = 'gate-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: GATE_TOOL, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
    ...(agent ? { agent } : {})
  });
  const hit = batch.results.find(r => r.callId === callId);
  assert.ok(hit, 'gate tool result must exist');
  return hit.result;
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

function getGateService(ctx) {
  return (typeof ctx.reflect?.get === 'function' ? ctx.reflect.get(GATE_SERVICE) : undefined) ?? ctx.candidateAcceptanceGate;
}

function readDecisionSnapshot(gateService, agent) {
  if (!gateService || typeof gateService.read !== 'function' || !agent || typeof agent.id !== 'string') return null;
  const state = gateService.read(agent.id);
  if (!state || typeof state !== 'object') return null;
  return {
    accepted: state.accepted,
    verficationStatus: state.verficationStatus,
    S: state.S,
    reason: state.reason,
    selectedCategory: state.selectedCategory,
    selectedCropId: state.selectedCropId
  };
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') assert.fail('unexpected role: ' + role);
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs) && defs.some(d => d.name === GATE_TOOL), 'candidate-acceptance-gate tool must be registered');
  const gateService = getGateService(ctx);
  assert.ok(gateService, 'candidateAcceptanceGate service must be provided');
  assert.equal(typeof gateService.read, 'function');
  assert.equal(typeof gateService.isAccepted, 'function');

  const sessionId = 'gate-rt-' + globalThis.crypto.randomUUID();
  const created = await ctx.agents.create({ sessionId });
  try {
    const agentId = created.agent?.id;
    assert.equal(typeof agentId, 'string', 'created agent must expose id');
    const rand = globalThis.crypto.randomUUID();
    const requested = 'synthetic-mug-' + rand;
    const refs = [[1, 0]];
    const highCrop = 'crop-high-' + rand;

    // Enabled positive path: highest-confidence crop, requested category, S = cos([0.6,0.8],[1,0]) = 0.6, anchor co-present.
    const positiveInput = makeInput(requested, [
      { category: requested, confidence: 0.3, cropId: 'crop-low-' + rand, embedding: [0, 1] },
      { category: requested, confidence: 0.93, cropId: highCrop, embedding: [0.6, 0.8] }
    ], refs, true, true);
    const positive = await runGateTool(ctx, assert, positiveInput, created.agent);
    assert.equal(positive.isError, false, positive.error?.message);
    const pv = positive.value;
    const pe = expectedDecision(positiveInput, true);
    assert.equal(pv.accepted, pe.accepted);
    assert.equal(pv.verficationStatus, pe.status);
    assert.equal(pv.accepted, true);
    assert.equal(pv.verficationStatus, 'ACCEPTED');
    assert.equal(pv.selectedCategory, requested);
    assert.equal(pv.selectedCropId, highCrop);
    assert.ok(Math.abs(pv.S - cos([0.6, 0.8], [1, 0])) < 1e-9);
    assert.ok(Math.abs(pv.S - 0.6) < 1e-9);
    let state = gateService.read(agentId);
    assert.ok(state, 'gate service must hold the accepted decision for this session');
    assert.equal(state.accepted, true);
    assert.equal(state.verficationStatus, 'ACCEPTED');
    assert.equal(state.selectedCropId, highCrop);
    assert.ok(Math.abs(state.S - 0.6) < 1e-9);
    assert.equal(gateService.isAccepted(agentId), true);

    // Anchor missing for context-stable target -> NOT_VERIFIED and stored state changes from accepted to not accepted.
    const anchorMissing = makeInput(requested, [
      { category: requested, confidence: 0.93, cropId: highCrop, embedding: [0.6, 0.8] }
    ], refs, true, false);
    const negative = await runGateTool(ctx, assert, anchorMissing, created.agent);
    assert.equal(negative.isError, false, negative.error?.message);
    const nv = negative.value;
    const ne = expectedDecision(anchorMissing, true);
    assert.equal(nv.accepted, ne.accepted);
    assert.equal(nv.verficationStatus, ne.status);
    assert.equal(nv.accepted, false);
    assert.equal(nv.verficationStatus, 'NOT_VERIFIED');
    assert.equal(nv.selectedCategory, requested);
    assert.equal(nv.selectedCropId, highCrop);
    assert.ok(Math.abs(nv.S - 0.6) < 1e-9);
    state = gateService.read(agentId);
    assert.ok(state);
    assert.equal(state.accepted, false);
    assert.equal(state.verficationStatus, 'NOT_VERIFIED');
    assert.equal(gateService.isAccepted(agentId), false);

    // S below Tapp=0.6 -> NOT_VERIFIED.
    const belowEmbedding = [0.5, Math.sqrt(1 - 0.25)];
    const belowInput = makeInput(requested, [
      { category: requested, confidence: 0.9, cropId: 'crop-below-' + rand, embedding: belowEmbedding }
    ], refs, false, true);
    const below = await runGateTool(ctx, assert, belowInput, created.agent);
    assert.equal(below.isError, false, below.error?.message);
    const be = expectedDecision(belowInput, true);
    assert.equal(below.value.accepted, be.accepted);
    assert.equal(below.value.verficationStatus, be.status);
    assert.equal(below.value.accepted, false);
    assert.equal(below.value.verficationStatus, 'NOT_VERIFIED');
    assert.ok(Math.abs(below.value.S - cos(belowEmbedding, [1, 0])) < 1e-9);
    assert.ok(below.value.S < TAPP);
    state = gateService.read(agentId);
    assert.ok(state);
    assert.equal(state.accepted, false);
    assert.equal(state.verficationStatus, 'NOT_VERIFIED');

    // Highest-confidence detection is another category even though a lower-confidence requested detection exists -> NOT_VERIFIED.
    const bookCategory = 'synthetic-book-' + rand;
    const mismatchInput = makeInput(requested, [
      { category: requested, confidence: 0.2, cropId: 'requested-low-' + rand, embedding: [1, 0] },
      { category: bookCategory, confidence: 0.95, cropId: 'book-high-' + rand, embedding: [1, 0] }
    ], refs, false, true);
    const mismatch = await runGateTool(ctx, assert, mismatchInput, created.agent);
    assert.equal(mismatch.isError, false, mismatch.error?.message);
    const me = expectedDecision(mismatchInput, true);
    assert.equal(mismatch.value.accepted, me.accepted);
    assert.equal(mismatch.value.accepted, false);
    assert.equal(mismatch.value.verficationStatus, 'NOT_VERIFIED');
    assert.equal(mismatch.value.selectedCategory, bookCategory);
    assert.equal(mismatch.value.selectedCropId, 'book-high-' + rand);
    state = gateService.read(agentId);
    assert.ok(state);
    assert.equal(state.accepted, false);
    assert.equal(state.verficationStatus, 'NOT_VERIFIED');

    // Context-movable target (contextStability=false) does not require an anchor.
    const movableInput = makeInput(requested, [
      { category: requested, confidence: 0.9, cropId: 'movable-' + rand, embedding: [1, 0] }
    ], refs, false, false);
    const movable = await runGateTool(ctx, assert, movableInput, created.agent);
    assert.equal(movable.isError, false, movable.error?.message);
    assert.equal(movable.value.accepted, true);
    assert.equal(movable.value.verficationStatus, 'ACCEPTED');
    assert.ok(Math.abs(movable.value.S - 1) < 1e-9);
    state = gateService.read(agentId);
    assert.ok(state);
    assert.equal(state.accepted, true);
    assert.equal(gateService.isAccepted(agentId), true);

    // Inclusive boundary and max over the reference bank: max(cos([1,0],[0,1])=0, cos([1,0],[0.6,0.8])=0.6) = 0.6.
    const boundaryRefs = [[0, 1], [0.6, 0.8]];
    const boundaryInput = makeInput(requested, [
      { category: requested, confidence: 0.88, cropId: 'boundary-' + rand, embedding: [1, 0] }
    ], boundaryRefs, false, false);
    assert.ok(Math.abs(maxSim([1, 0], boundaryRefs) - 0.6) < 1e-9);
    const boundary = await runGateTool(ctx, assert, boundaryInput, created.agent);
    assert.equal(boundary.isError, false, boundary.error?.message);
    assert.equal(boundary.value.accepted, true);
    assert.equal(boundary.value.verficationStatus, 'ACCEPTED');
    assert.ok(Math.abs(boundary.value.S - 0.6) < 1e-9);

    // Top-level candidateEmbedding can supply the selected crop embedding.
    const topEmbeddingInput = {
      requestedCategory: requested,
      detections: [{ category: requested, confidence: 0.88, cropId: 'top-embed-' + rand }],
      candidateEmbedding: [1, 0],
      referenceEmbeddings: [[0.6, 0.8]],
      contextStability: false,
      anchorDetected: false
    };
    const topEmbedding = await runGateTool(ctx, assert, topEmbeddingInput, created.agent);
    assert.equal(topEmbedding.isError, false, topEmbedding.error?.message);
    assert.equal(topEmbedding.value.accepted, true);
    assert.equal(topEmbedding.value.verficationStatus, 'ACCEPTED');
    assert.equal(topEmbedding.value.selectedCropId, 'top-embed-' + rand);
    assert.ok(Math.abs(topEmbedding.value.S - 0.6) < 1e-9);

    // No detections -> NOT_VERIFIED.
    const emptyInput = makeInput(requested, [], refs, true, true);
    const empty = await runGateTool(ctx, assert, emptyInput, created.agent);
    assert.equal(empty.isError, false, empty.error?.message);
    assert.equal(empty.value.accepted, false);
    assert.equal(empty.value.verficationStatus, 'NOT_VERIFIED');
    state = gateService.read(agentId);
    assert.ok(state);
    assert.equal(state.accepted, false);

    // Invalid embeddings fail closed and never produce acceptance.
    const missingEmbedding = makeInput(requested, [
      { category: requested, confidence: 0.9, cropId: 'no-embed-' + rand }
    ], refs, false, false);
    const missing = await runGateTool(ctx, assert, missingEmbedding, created.agent);
    assert.notEqual(missing.value?.accepted, true, 'missing embedding must not be accepted');
    assert.ok(missing.isError === true || missing.value?.accepted === false, 'missing embedding must fail closed');

    const zeroInput = makeInput(requested, [
      { category: requested, confidence: 0.9, cropId: 'zero-' + rand, embedding: [0, 0] }
    ], refs, false, false);
    const zero = await runGateTool(ctx, assert, zeroInput, created.agent);
    assert.notEqual(zero.value?.accepted, true, 'zero embedding must not be accepted');
    assert.ok(zero.isError === true || zero.value?.accepted === false, 'zero embedding must fail closed');
  } finally {
    await created.dispose();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'evaluationFeedback') assert.fail('unexpected role: ' + role);
  assert.equal(typeof runTask, 'function', 'runTask must be supplied');
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask must be supplied for the disabled-gate baseline');
  const gateService = getGateService(ctx);
  assert.ok(gateService, 'candidateAcceptanceGate service must be provided during the active run');
  assert.equal(typeof gateService.read, 'function');

  const rand = globalThis.crypto.randomUUID();
  const requested = 'synthetic-mug-' + rand;
  const refs = [[1, 0]];
  const positiveCrop = 'crop-high-' + rand;
  const positiveArgs = {
    requestedCategory: requested,
    detections: [
      { category: requested, confidence: 0.3, cropId: 'crop-low-' + rand, embedding: [0, 1] },
      { category: requested, confidence: 0.93, cropId: positiveCrop, embedding: [0.6, 0.8] }
    ],
    referenceEmbeddings: refs,
    contextStability: true,
    anchorDetected: true
  };
  let positiveSnapshot = null;
  const positiveResult = await runTask({
    prompt: 'Verify the synthetic candidate using the candidate-acceptance-gate tool.',
    responses: [
      { tool: GATE_TOOL, arguments: positiveArgs },
      'Verification complete.'
    ],
    after: (agent) => {
      positiveSnapshot = readDecisionSnapshot(gateService, agent);
    }
  });
  assert.ok(positiveResult && Array.isArray(positiveResult.requests), 'runTask must return requests');
  assert.ok(Array.isArray(positiveResult.events), 'runTask must return events');
  assert.ok(positiveResult.requests.length >= 2, 'expected at least two model requests');
  const call = positiveResult.events.find(e => e.type === 'tool/call' && e.data?.name === GATE_TOOL);
  assert.ok(call?.data?.callId, 'tool/call for gate tool must exist');
  const parsedArgs = JSON.parse(call.data.arguments);
  assert.equal(parsedArgs.requestedCategory, requested);
  const message = positiveResult.events.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'tool/result must exist for the gate call');
  assert.notEqual(message.isError, true, 'positive gate result must not be an error');
  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object' && !Array.isArray(payload), 'decoded gate payload must be an object');
  const expectedPositive = expectedDecision({ ...positiveArgs }, true);
  assert.equal(payload.accepted, expectedPositive.accepted);
  assert.equal(payload.verficationStatus, expectedPositive.status);
  assert.equal(payload.accepted, true);
  assert.equal(payload.verficationStatus, 'ACCEPTED');
  assert.equal(payload.selectedCategory, requested);
  assert.equal(payload.selectedCropId, positiveCrop);
  assert.ok(Math.abs(payload.S - maxSim([0.6, 0.8], refs)) < 1e-9);
  assert.ok(Math.abs(payload.S - 0.6) < 1e-9);
  assert.ok(positiveSnapshot, 'gate service must expose the accepted decision after a real turn');
  assert.equal(positiveSnapshot.accepted, true);
  assert.equal(positiveSnapshot.verficationStatus, 'ACCEPTED');
  assert.equal(positiveSnapshot.selectedCropId, positiveCrop);
  assert.ok(Math.abs(positiveSnapshot.S - 0.6) < 1e-9);

  const negRand = globalThis.crypto.randomUUID();
  const negRequested = 'synthetic-mug-' + negRand;
  const negCrop = 'crop-high-' + negRand;
  const negativeArgs = {
    requestedCategory: negRequested,
    detections: [
      { category: negRequested, confidence: 0.93, cropId: negCrop, embedding: [0.6, 0.8] }
    ],
    referenceEmbeddings: refs,
    contextStability: true,
    anchorDetected: false
  };
  let negativeSnapshot = null;
  const negativeResult = await runTask({
    prompt: 'Verify the synthetic candidate when the context anchor is absent.',
    responses: [
      { tool: GATE_TOOL, arguments: negativeArgs },
      'Verification complete.'
    ],
    after: (agent) => {
      negativeSnapshot = readDecisionSnapshot(gateService, agent);
    }
  });
  assert.ok(negativeResult && Array.isArray(negativeResult.requests), 'negative runTask must return requests');
  assert.ok(Array.isArray(negativeResult.events), 'negative runTask must return events');
  const negCall = negativeResult.events.find(e => e.type === 'tool/call' && e.data?.name === GATE_TOOL);
  assert.ok(negCall?.data?.callId, 'negative tool/call must exist');
  const negMessage = negativeResult.events.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === negCall.data.callId)?.data?.message;
  assert.ok(negMessage, 'negative tool/result must exist');
  assert.notEqual(negMessage.isError, true, 'negative gate result must not be an error');
  const negPayload = unwrap(negMessage.content);
  assert.ok(negPayload && typeof negPayload === 'object' && !Array.isArray(negPayload), 'decoded negative gate payload must be an object');
  const expectedNegative = expectedDecision({ ...negativeArgs }, true);
  assert.equal(negPayload.accepted, expectedNegative.accepted);
  assert.equal(negPayload.verficationStatus, expectedNegative.status);
  assert.equal(negPayload.accepted, false);
  assert.equal(negPayload.verficationStatus, 'NOT_VERIFIED');
  assert.equal(negPayload.selectedCategory, negRequested);
  assert.equal(negPayload.selectedCropId, negCrop);
  assert.ok(Math.abs(negPayload.S - 0.6) < 1e-9);
  assert.ok(negativeSnapshot, 'gate service must expose the NOT_VERIFIED decision after the negative turn');
  assert.equal(negativeSnapshot.accepted, false);
  assert.equal(negativeSnapshot.verficationStatus, 'NOT_VERIFIED');
  assert.equal(positiveSnapshot.accepted, true);

  // Disabled/unmounted gate baseline: same all-pass candidate in a profile without the gate must not produce ACCEPTED.
  let baselineResult = null;
  let baselineFailure = null;
  try {
    baselineResult = await runBaselineTask({
      prompt: 'Verify the synthetic candidate using the candidate-acceptance-gate tool.',
      responses: [
        { tool: GATE_TOOL, arguments: positiveArgs },
        'Verification complete.'
      ]
    });
  } catch (error) {
    baselineFailure = error;
  }
  if (baselineResult) {
    assert.ok(Array.isArray(baselineResult.events), 'baseline must return events');
    const gateCalls = baselineResult.events.filter(e => e.type === 'tool/call' && e.data?.name === GATE_TOOL);
    assert.ok(gateCalls.length >= 1, 'baseline must attempt the same gate input');
    for (const gateCall of gateCalls) {
      assert.ok(gateCall.data?.callId, 'baseline gate call must have callId');
      const gateMessage = baselineResult.events.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === gateCall.data.callId)?.data?.message;
      assert.ok(gateMessage, 'baseline gate call must yield a tool result');
      const gatePayload = unwrap(gateMessage.content);
      if (gatePayload && typeof gatePayload === 'object' && !Array.isArray(gatePayload)) {
        assert.notEqual(gatePayload.accepted, true, 'disabled/unmounted gate must not accept');
        assert.notEqual(gatePayload.verficationStatus, 'ACCEPTED', 'disabled/unmounted gate must not report ACCEPTED');
      }
      assert.ok(gateMessage.isError === true || gatePayload?.accepted === false, 'disabled/unmounted gate must fail or not accept');
    }
    const acceptedEvents = baselineResult.events.filter(e => {
      if (e.type !== 'tool/result' || !e.data?.message) return false;
      const decoded = unwrap(e.data.message.content);
      return !!decoded && typeof decoded === 'object' && decoded.accepted === true && decoded.verficationStatus === 'ACCEPTED';
    });
    assert.equal(acceptedEvents.length, 0, 'baseline without the gate must not produce an ACCEPTED result');
  } else {
    assert.ok(baselineFailure, 'baseline must either run or report the absent gate');
    assert.match(String(baselineFailure?.message ?? baselineFailure), /candidate-acceptance-gate|unknown|not found|not registered|unavailable|not available|tool/i);
  }
}
