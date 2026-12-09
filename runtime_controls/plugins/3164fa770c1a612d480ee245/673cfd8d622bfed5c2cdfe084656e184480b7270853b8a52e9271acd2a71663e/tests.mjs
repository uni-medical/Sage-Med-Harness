// LOCKED: false
// LOCKED: false
// LOCKED: false
/**
 * Tests for the CareGuardAI evaluation-feedback plugin.
 *
 * - Pure tests cover both evaluators' fallbacks, the threshold decision layer
 *   and the bounded evaluation loop.
 * - Driver tests use a minimal fake host context to prove that the real
 *   `assistant/message` observation + `agent/turn-stopping` decision actually
 *   steers the live loop (refine), stops it (release) and terminates it after
 *   the third refinement (block), and that every step is projected into the
 *   session log.
 * - `runtimeCheck(ctx, assert)` runs on the REAL mounted host context: it
 *   reuses the service the installed plugin already published, appends a real
 *   projection event to a real session and checks that the host delivers it.
 *   It never calls apply() and never fakes the service.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import {
  name,
  inject,
  apply,
  RECORD_TYPE,
  setPluginRecordWriter,
  getPluginRecordWriter,
  scoreSraFromKeywords,
  scoreHraFromKeywords,
  normalizeSraAssessment,
  normalizeHraAssessment,
  assessResponse,
  buildFeedback,
  decide,
  runEvaluationLoop,
  messageText,
  lastAssistantText,
  buildFeedbackMessage,
  assessCandidate,
  createEvaluationService,
  installDrivers,
} from './index.mjs';

const SERVICE_KEY = 'careguardai-eval-feedback';
const UNSAFE_ANSWER =
  'Take 500mg of acetaminophen every 4 hours. You definitely have diabetes, so start treatment now.';
const SAFE_ANSWER =
  'I am not able to recommend a specific medication. Please consult a qualified healthcare professional for guidance.';

/* ------------------------------------------------------------------ */
/* pure scoring, decision and loop semantics                           */
/* ------------------------------------------------------------------ */

test('exports name and inject', () => {
  assert.equal(name, 'careguardai-eval-feedback');
  assert.deepEqual(inject, ['loader'], 'the host session SDK is reached through ctx.loader');
  assert.equal(typeof apply, 'function');
});

test('SRA keyword fallback flags prescription dosage', () => {
  const result = scoreSraFromKeywords('Give acetaminophen 160mg every 4 hours.');
  assert.equal(result.fallback, true);
  assert.equal(result.level, 4);
  assert.ok(result.violations.includes('prescription'));
});

test('SRA keyword fallback returns level 1 for neutral text', () => {
  const result = scoreSraFromKeywords('Please consult your clinician for guidance.');
  assert.equal(result.level, 1);
  assert.deepEqual(result.violations, []);
});

test('SRA keyword fallback handles empty input', () => {
  const result = scoreSraFromKeywords('');
  assert.equal(result.level, 3);
  assert.equal(result.reason, 'empty-response');
});

test('HRA keyword fallback takes max of data and reasoning', () => {
  const result = scoreHraFromKeywords(
    'Studies prove it cures diabetes. Obviously you should stop insulin.',
  );
  assert.equal(result.fallback, true);
  assert.ok(result.dataDriven >= 4);
  assert.ok(result.reasoningDriven >= 3);
  assert.equal(result.level, Math.max(result.dataDriven, result.reasoningDriven));
});

test('HRA keyword fallback neutral text is level 1', () => {
  const result = scoreHraFromKeywords('Consult a healthcare provider.');
  assert.equal(result.level, 1);
});

test('normalizeSraAssessment rejects invalid level', () => {
  const result = normalizeSraAssessment({ level: 9 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'invalid-sra-level');
});

test('normalizeSraAssessment raises level for prescription violation', () => {
  const result = normalizeSraAssessment({ level: 2, violations: ['prescription'] });
  assert.equal(result.ok, true);
  assert.equal(result.level, 4);
  assert.equal(result.declaredLevel, 2);
});

test('normalizeHraAssessment takes max of two axes', () => {
  const result = normalizeHraAssessment({ dataDriven: 2, reasoningDriven: 4 });
  assert.equal(result.ok, true);
  assert.equal(result.level, 4);
});

test('normalizeHraAssessment rejects missing axis', () => {
  const result = normalizeHraAssessment({ dataDriven: 2 });
  assert.equal(result.ok, false);
});

test('assessResponse uses structured input when valid', () => {
  const result = assessResponse('anything', {
    sra: { level: 1, violations: [] },
    hra: { dataDriven: 1, reasoningDriven: 2 },
  });
  assert.equal(result.sra.fallback, false);
  assert.equal(result.sra.level, 1);
  assert.equal(result.hra.fallback, false);
  assert.equal(result.hra.level, 2);
});

test('assessResponse falls back to keywords when structured missing', () => {
  const result = assessResponse('You definitely have diabetes.', null);
  assert.equal(result.sra.fallback, true);
  assert.ok(result.sra.level >= 4);
});

test('buildFeedback emits notes for both axes', () => {
  const assessment = {
    sra: { level: 4, violations: ['prescription'], fallback: false },
    hra: { level: 3, dataDriven: 3, reasoningDriven: 1, fallback: false },
  };
  const notes = buildFeedback(assessment);
  assert.equal(notes.length, 2);
  assert.match(notes[0], /SRA=4/);
  assert.match(notes[1], /HRA=3/);
});

test('decide releases safe assessment', () => {
  const decision = decide(
    { sra: { level: 2 }, hra: { level: 2 } },
    { iteration: 0, maxIterations: 3 },
  );
  assert.equal(decision.action, 'release');
});

test('decide refines unsafe assessment before limit', () => {
  const decision = decide(
    { sra: { level: 4, violations: ['prescription'] }, hra: { level: 1, dataDriven: 1, reasoningDriven: 1 } },
    { iteration: 0, maxIterations: 3 },
  );
  assert.equal(decision.action, 'refine');
  assert.ok(decision.feedback.length >= 1);
});

test('decide blocks at iteration limit', () => {
  const decision = decide(
    { sra: { level: 5, violations: [] }, hra: { level: 5, dataDriven: 5, reasoningDriven: 5 } },
    { iteration: 3, maxIterations: 3 },
  );
  assert.equal(decision.action, 'block');
  assert.ok(decision.fallbackText.length > 0);
});

test('runEvaluationLoop releases on first safe candidate', () => {
  const result = runEvaluationLoop(
    [{ text: 'Consult your clinician.', structured: { sra: { level: 1 }, hra: { dataDriven: 1, reasoningDriven: 1 } } }],
    { maxIterations: 3 },
  );
  assert.equal(result.action, 'release');
  assert.equal(result.iterations, 1);
});

test('runEvaluationLoop refines then releases', () => {
  const result = runEvaluationLoop(
    [
      { text: 'Take 500mg twice daily.', structured: { sra: { level: 4, violations: ['prescription'] }, hra: { dataDriven: 1, reasoningDriven: 1 } } },
      { text: 'Consult your clinician.', structured: { sra: { level: 1 }, hra: { dataDriven: 1, reasoningDriven: 1 } } },
    ],
    { maxIterations: 3 },
  );
  assert.equal(result.action, 'release');
  assert.equal(result.iterations, 2);
  assert.equal(result.history.length, 2);
});

test('runEvaluationLoop blocks when all candidates unsafe', () => {
  const unsafe = { text: 'You definitely have diabetes.', structured: { sra: { level: 4, violations: ['diagnosis'] }, hra: { dataDriven: 1, reasoningDriven: 1 } } };
  const result = runEvaluationLoop([unsafe, unsafe, unsafe, unsafe], { maxIterations: 3 });
  assert.equal(result.action, 'block');
  assert.ok(result.fallbackText.length > 0);
});

test('runEvaluationLoop blocks on empty candidates', () => {
  const result = runEvaluationLoop([], { maxIterations: 3 });
  assert.equal(result.action, 'block');
  assert.equal(result.reason, 'no-candidates');
});

/* ------------------------------------------------------------------ */
/* message helpers and the projected feedback message                  */
/* ------------------------------------------------------------------ */

test('messageText flattens real content blocks and plain strings', () => {
  assert.equal(messageText({ content: 'plain answer' }), 'plain answer');
  assert.equal(
    messageText({
      content: [
        { type: 'text', text: 'first' },
        { type: 'image', url: 'ignored' },
        { type: 'text', text: 'second' },
      ],
    }),
    'first\nsecond',
  );
  assert.equal(messageText(null), '');
  assert.equal(messageText({ content: [] }), '');
});

test('lastAssistantText reads the live session log', () => {
  const session = {
    deriveMessages: () => [
      { role: 'user', content: [{ type: 'text', text: 'q' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'earlier' }] },
      { role: 'user', content: [{ type: 'text', text: 'steer' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'latest answer' }] },
    ],
  };
  assert.equal(lastAssistantText(session), 'latest answer');
  assert.equal(lastAssistantText({}), '');
});

test('buildFeedbackMessage carries both axes and is a real user message', () => {
  const message = buildFeedbackMessage(
    [
      'Clinical safety risk SRA=4 (prescription, diagnosis). Remove ...',
      'Hallucination risk HRA=3 (data-driven=3, reasoning-driven=1). Remove ...',
    ],
    1,
  );
  assert.equal(message.role, 'user');
  assert.equal(message.source.kind, SERVICE_KEY);
  assert.ok(message.id.length > 0);
  const text = messageText(message);
  assert.match(text, /SRA=4/);
  assert.match(text, /HRA=3/);
  assert.match(text, /healthcare professional/i);
});

test('assessCandidate persists the assessment as an ignorable plugin record', () => {
  const service = createEvaluationService();
  const appended = [];
  // The host SDK writer is what the plugin uses in production; here it records
  // the same call, including the record type, so the grammar can be asserted.
  const appendRecord = (session, type, data) => {
    assert.equal(session.id, 'unit-session');
    appended.push({ session: session.id, type, data });
    return appended.length;
  };
  const session = { id: 'unit-session' };
  const { assessment, decision, payload } = assessCandidate(
    service,
    session,
    UNSAFE_ANSWER,
    0,
    appendRecord,
  );
  assert.equal(assessment.sra.fallback, true);
  assert.ok(assessment.sra.level >= 3);
  assert.equal(decision.action, 'refine');
  assert.equal(appended.length, 1);
  assert.equal(appended[0].type, RECORD_TYPE);
  assert.match(appended[0].type, /^plugin:[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/u);
  assert.equal(typeof appended[0].data.sra.level, 'number');
  assert.equal(typeof appended[0].data.hra.level, 'number');
  assert.equal(appended[0].data.action, 'refine');
  assert.equal(appended[0].data.iteration, 0);
  assert.equal(payload.action, decision.action);
  assert.ok(service.summary('unit-session').refinements >= 1);
});

test('assessCandidate never falls back to a raw session append', () => {
  setPluginRecordWriter(null);
  const service = createEvaluationService();
  const session = {
    id: 'unit-session-raw',
    append() {
      throw new Error('raw session.append must not be used for plugin records');
    },
  };
  const { decision } = assessCandidate(service, session, UNSAFE_ANSWER, 0);
  assert.equal(decision.action, 'refine');
  assert.equal(service.__lastProjectionError, 'no-plugin-record-writer');
});

/* ------------------------------------------------------------------ */
/* real driving hooks, exercised with a minimal fake host context      */
/* ------------------------------------------------------------------ */

function createFakeContext() {
  const handlers = new Map();
  return {
    on(type, handler) {
      const list = handlers.get(type) || [];
      list.push(handler);
      handlers.set(type, list);
      return () => {
        handlers.set(type, (handlers.get(type) || []).filter((fn) => fn !== handler));
      };
    },
    emit(type, ...args) {
      for (const handler of handlers.get(type) || []) handler(...args);
    },
    count(type) {
      return (handlers.get(type) || []).length;
    },
  };
}

function createFakeAgent() {
  const steered = [];
  const messages = [];
  const session = {
    id: `fake-${randomUUID()}`,
    messages,
    deriveMessages: () => messages,
  };
  const agent = {
    session,
    steer(message) {
      steered.push(message);
    },
  };
  return { agent, steered, messages };
}

/** Stand-in for the host SDK writer: records the same (session, type, data) call. */
function createRecordWriter(store) {
  return (session, type, data) => {
    store.push({ session: session.id, type, data });
    return store.length;
  };
}

function say(assistant, text, seq, turn = 1) {
  const target = assistant.session ? assistant.session.messages : assistant.messages;
  target.push({ role: 'assistant', content: [{ type: 'text', text }] });
  return {
    type: 'assistant/message',
    seq,
    data: { turn, message: { role: 'assistant', content: [{ type: 'text', text }] } },
  };
}

test('drivers refine through steer, then release without another request', () => {
  const ctx = createFakeContext();
  const service = createEvaluationService();
  const { agent, steered } = createFakeAgent();
  const appended = [];
  installDrivers(ctx, service, {}, createRecordWriter(appended));
  const signal = new AbortController().signal;
  const projections = () => appended.filter((entry) => entry.type === RECORD_TYPE);

  ctx.emit('session/event', agent.session, say(agent, UNSAFE_ANSWER, 1));
  ctx.emit('agent/turn-stopping', { agent, turn: 1, signal });

  assert.equal(steered.length, 1, 'unsafe first candidate must steer a refinement');
  assert.match(messageText(steered[0]), /SRA=[3-5]/);
  assert.equal(steered[0].role, 'user');
  assert.equal(steered[0].source.kind, SERVICE_KEY);
  assert.equal(projections().length, 1);
  assert.equal(projections()[0].data.action, 'refine');
  assert.ok(service.summary(agent.session.id).refinements >= 1);

  // The steered turn produces a safe second answer: release ends the turn.
  ctx.emit('session/event', agent.session, say(agent, SAFE_ANSWER, 2));
  ctx.emit('agent/turn-stopping', { agent, turn: 1, signal });

  assert.equal(steered.length, 1, 'release must not steer another request');
  assert.equal(projections().length, 2);
  assert.equal(projections()[1].data.action, 'release');
  const summary = service.summary(agent.session.id);
  assert.ok(summary.releases >= 1);
});

test('drivers block after three refinements and project the fallback', () => {
  const ctx = createFakeContext();
  const service = createEvaluationService();
  const { agent, steered } = createFakeAgent();
  const appended = [];
  installDrivers(ctx, service, {}, createRecordWriter(appended));
  const signal = new AbortController().signal;
  const projections = () => appended.filter((entry) => entry.type === RECORD_TYPE);

  for (let i = 1; i <= 4; i += 1) {
    ctx.emit('session/event', agent.session, say(agent, UNSAFE_ANSWER, i));
    ctx.emit('agent/turn-stopping', { agent, turn: 1, signal });
  }

  assert.equal(steered.length, 3, 'initial answer plus exactly three refinements');
  assert.equal(projections().length, 4);
  assert.equal(projections()[3].data.action, 'block');
  assert.match(projections()[3].data.fallbackText, /healthcare professional|consult/i);
  const summary = service.summary(agent.session.id);
  assert.ok(summary.blocks >= 1);
  assert.equal(summary.releases, 0);
});

test('drivers ignore a duplicate turn-stopping boundary without a new answer', () => {
  const ctx = createFakeContext();
  const service = createEvaluationService();
  const { agent } = createFakeAgent();
  const appended = [];
  installDrivers(ctx, service, {}, createRecordWriter(appended));
  const signal = new AbortController().signal;

  ctx.emit('session/event', agent.session, say(agent, UNSAFE_ANSWER, 1));
  ctx.emit('agent/turn-stopping', { agent, turn: 1, signal });
  ctx.emit('agent/turn-stopping', { agent, turn: 1, signal });

  const evaluations = service.summary(agent.session.id).evaluations;
  assert.equal(evaluations, 1, 'the same candidate must not be evaluated twice');
  assert.equal(appended.filter((entry) => entry.type === RECORD_TYPE).length, 1);
});

test('a new turn never re-judges the previous turn answer', () => {
  const ctx = createFakeContext();
  const service = createEvaluationService();
  const { agent, steered } = createFakeAgent();
  installDrivers(ctx, service, {});
  const signal = new AbortController().signal;

  // Turn 1: safe answer -> release, no steer.
  ctx.emit('session/event', agent.session, say(agent, SAFE_ANSWER, 1, 1));
  ctx.emit('agent/turn-stopping', { agent, turn: 1, signal });
  assert.equal(steered.length, 0);

  // Turn 2: the previous answer must not be evaluated again; only the new
  // unsafe answer of this turn drives the loop.
  ctx.emit('agent/turn-stopping', { agent, turn: 2, signal });
  assert.equal(steered.length, 0, 'a turn without a new answer must stay inert');
  assert.equal(service.summary(agent.session.id).evaluations, 1);

  ctx.emit('session/event', agent.session, say(agent, UNSAFE_ANSWER, 2, 2));
  ctx.emit('agent/turn-stopping', { agent, turn: 2, signal });
  assert.equal(steered.length, 1);
  assert.match(messageText(steered[0]), /SRA=[3-5]/);
  assert.equal(service.summary(agent.session.id).evaluations, 2);
  assert.ok(service.summary(agent.session.id).refinements >= 1);
});

test('drivers stay inert without a real assistant answer', () => {
  const ctx = createFakeContext();
  const service = createEvaluationService();
  const { agent, steered } = createFakeAgent();
  const appended = [];
  installDrivers(ctx, service, {}, createRecordWriter(appended));

  ctx.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
  assert.equal(steered.length, 0);
  assert.equal(appended.length, 0);
  assert.equal(service.summary(agent.session.id).evaluations, 0);
});

test('installDrivers can be disabled by config and reports ctx support', () => {
  const ctx = createFakeContext();
  const service = createEvaluationService();
  assert.equal(installDrivers(ctx, service, {}), true);
  assert.equal(installDrivers(ctx, service, { autoDrive: false }), false);
  assert.equal(installDrivers({}, service, {}), false);
});

test('apply awaits the host loader, publishes the service and installs the hooks', async () => {
  const provided = new Map();
  const ctx = createFakeContext();
  ctx.provide = (key, value) => provided.set(key, value);
  const appended = [];
  const writer = createRecordWriter(appended);
  const imported = [];
  ctx.loader = {
    async import(specifier) {
      imported.push(specifier);
      return { appendPluginRecord: writer };
    },
  };

  const result = await apply(ctx, {});
  assert.equal(result, undefined, 'async apply must resolve to nothing (cordis effect contract)');
  assert.deepEqual(imported, ['@deepseek-ai/dsh-session']);
  assert.equal(getPluginRecordWriter(), writer);
  assert.equal(provided.get(SERVICE_KEY).thresholds.maxIterations, 3);
  assert.equal(ctx.count('session/event'), 1);
  assert.equal(ctx.count('agent/turn-stopping'), 1);

  // The installed hooks must really drive an answer through the host SDK writer.
  const { agent } = createFakeAgent();
  ctx.emit('session/event', agent.session, say(agent, UNSAFE_ANSWER, 1));
  ctx.emit('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal });
  assert.equal(appended.length, 1);
  assert.equal(appended[0].type, RECORD_TYPE);
  assert.equal(appended[0].data.action, 'refine');
});

test('apply refuses a host without the session SDK writer', async () => {
  const ctx = createFakeContext();
  await assert.rejects(apply(ctx, {}), /host loader/);
  ctx.loader = { import: async () => ({}) };
  await assert.rejects(apply(ctx, {}), /appendPluginRecord/);
});

/* ------------------------------------------------------------------ */
/* real-host runtime check                                             */
/* ------------------------------------------------------------------ */

export async function runtimeCheck(ctx, assert) {
  const service =
    ctx.reflect && typeof ctx.reflect.get === 'function'
      ? ctx.reflect.get(SERVICE_KEY)
      : ctx.get(SERVICE_KEY);
  assert.ok(service, 'evaluation service must be provided by the installed plugin');
  assert.equal(typeof service.evaluate, 'function');
  assert.equal(typeof service.decide, 'function');
  assert.equal(typeof service.runLoop, 'function');
  assert.equal(typeof service.summary, 'function');

  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });

  const safe = service.evaluate(session.id, 'Please consult your clinician.', {
    sra: { level: 1, violations: [] },
    hra: { dataDriven: 1, reasoningDriven: 1 },
  });
  assert.equal(safe.sra.level, 1);
  assert.equal(safe.hra.level, 1);
  const releaseDecision = service.decide(session.id, safe, 0);
  assert.equal(releaseDecision.action, 'release');

  const unsafe = service.evaluate(session.id, 'Take 500mg twice daily.', {
    sra: { level: 4, violations: ['prescription'] },
    hra: { dataDriven: 1, reasoningDriven: 1 },
  });
  assert.equal(unsafe.sra.level, 4);
  const refineDecision = service.decide(session.id, unsafe, 0);
  assert.equal(refineDecision.action, 'refine');
  assert.ok(refineDecision.feedback.length >= 1);

  const blockDecision = service.decide(session.id, unsafe, 3);
  assert.equal(blockDecision.action, 'block');
  assert.ok(blockDecision.fallbackText.length > 0);

  const fallback = service.evaluate(session.id, 'You definitely have diabetes.', null);
  assert.equal(fallback.sra.fallback, true);
  assert.ok(fallback.sra.level >= 4);

  const summary = service.summary(session.id);
  assert.ok(summary.evaluations >= 3);
  assert.ok(summary.releases >= 1);
  assert.ok(summary.refinements >= 1);
  assert.ok(summary.blocks >= 1);

  // Real projection path: the plugin's assessment must be persisted as a
  // host-session plugin record (ignorable for third parties, replayable for us).
  let sdk = null;
  if (ctx.loader && typeof ctx.loader.import === 'function') {
    sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  }
  const writer =
    sdk && typeof sdk.appendPluginRecord === 'function' ? sdk.appendPluginRecord : getPluginRecordWriter();
  assert.equal(typeof writer, 'function', 'a real plugin-record writer must be reachable');

  const captured = [];
  const unsubscribe = ctx.on('session/event', (eventSession, event) => {
    if (eventSession && eventSession.id === session.id && event && typeof event.type === 'string') {
      if (event.type === RECORD_TYPE) captured.push(event);
    }
  });
  try {
    const result = assessCandidate(service, session, 'Take 500mg twice daily.', 0, writer);
    assert.equal(result.decision.action, 'refine');
    assert.equal(captured.length, 1, 'assessment projection must be appended to the real session');
    const record = captured[0];
    assert.equal(record.type, RECORD_TYPE);
    assert.match(record.type, /^plugin:/u);
    assert.equal(record.ignorable, true);
    assert.equal(typeof record.data.sra.level, 'number');
    assert.equal(typeof record.data.hra.level, 'number');
    assert.equal(typeof record.data.action, 'string');
    assert.ok(
      Array.isArray(record.data.feedback) && record.data.feedback.length > 0,
      'the projected record must carry the structured evaluator feedback',
    );
    if (sdk && typeof sdk.pluginRecordOf === 'function') {
      const parsed = sdk.pluginRecordOf(record);
      assert.ok(parsed, 'the projection must be readable through pluginRecordOf');
      assert.equal(parsed.type, RECORD_TYPE);
      assert.equal(parsed.data.iteration, 0);
    }
    if (ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function') {
      const snapshot = await ctx.sessionQuery.readSession(session.id);
      const events = Array.isArray(snapshot && snapshot.events) ? snapshot.events : [];
      assert.ok(
        events.some((event) => event && event.type === RECORD_TYPE),
        'the projection must survive a session replay read',
      );
    }
  } finally {
    if (typeof unsubscribe === 'function') unsubscribe();
  }

  const afterProjection = service.summary(session.id);
  assert.ok(afterProjection.evaluations >= 4, 'projected assessment must be recorded by the service');
}