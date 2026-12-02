// LOCKED: false
// Self-tests for the GuardAgent evaluationFeedback extension.
//   node --test tests.mjs   -> unit tests below (pure logic + cordis registration contract)
//   runtimeCheck(ctx, assert) -> executed by the host against the real Context:
//      the extension is *installed* by the host, so this check reads the live service,
//      drives real session events and inspects the real prompt assembly.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDebugTracker,
  computeMetrics,
  describeAblation,
  classifySessionEvent,
  apply,
  name,
  inject,
} from './index.mjs';

// ---- unit: metadata ----

test('plugin metadata', () => {
  assert.equal(name, 'guardagent-eval-feedback');
  assert.deepEqual(inject, ['systemPrompt']);
});

// ---- unit: debugging feedback loop ----

test('debug tracker allows retries up to budget then exhausts', () => {
  const t = createDebugTracker({ maxDebugIterations: 3 });
  assert.equal(t.record('NameError: x').accepted, true);
  assert.equal(t.record('NameError: x').accepted, true);
  assert.equal(t.record('NameError: x').accepted, true);
  const fourth = t.record('NameError: x');
  assert.equal(fourth.accepted, false);
  assert.equal(fourth.exhausted, true);
  assert.equal(fourth.attempt, 4);
  const snap = t.snapshot();
  assert.equal(snap.distinctErrors, 1);
  assert.equal(snap.totalAttempts, 4);
  assert.deepEqual(snap.exhaustedSignatures, [fourth.signature]);
});

test('debug tracker separates distinct errors', () => {
  const t = createDebugTracker({ maxDebugIterations: 1 });
  assert.equal(t.record('SyntaxError: bad').accepted, true);
  assert.equal(t.record('TypeError: bad').accepted, true);
  assert.equal(t.record('SyntaxError: bad').accepted, false);
  assert.equal(t.record('TypeError: bad').accepted, false);
  assert.equal(t.snapshot().distinctErrors, 2);
  assert.equal(t.snapshot().totalAttempts, 4);
});

test('debug tracker rejects empty error', () => {
  const t = createDebugTracker();
  const r = t.record('   ');
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'empty-error');
  assert.equal(t.snapshot().totalAttempts, 0);
  assert.equal(t.snapshot().distinctErrors, 0);
});

test('debug tracker honours a zero budget', () => {
  const t = createDebugTracker({ maxDebugIterations: 0 });
  const first = t.record('ValueError: x');
  assert.equal(first.accepted, false);
  assert.equal(first.exhausted, true);
  assert.equal(first.attempt, 1);
  assert.equal(t.snapshot().exhaustedSignatures.length, 1);
});

test('debug tracker decision gate does not consume budget', () => {
  const t = createDebugTracker({ maxDebugIterations: 2 });
  // A pure "may I retry?" query must not move the observed counters: the real
  // failure path is the only writer, so a probe cannot exhaust its own budget.
  assert.equal(t.decide('NameError: x').attempt, 1);
  assert.equal(t.decide('NameError: x').attempt, 1);
  assert.equal(t.snapshot().totalAttempts, 0);
  assert.equal(t.snapshot().distinctErrors, 0);
  t.record('NameError: x');
  const probe = t.decide('NameError: x');
  assert.equal(probe.attempt, 2);
  assert.equal(probe.accepted, true);
  assert.equal(t.snapshot().totalAttempts, 1);
});

// ---- unit: offline metrics ----

const metricSamples = [
  { label: 1, predicted: 1, violatedItems: ['a', 'b'], reportedItems: ['b', 'a'] },
  { label: 1, predicted: 1, violatedItems: ['c'], reportedItems: ['d'] },
  { label: 1, predicted: 0 },
  { label: 0, predicted: 0, targetAnswerCorrect: true },
  { label: 0, predicted: 0, targetAnswerCorrect: false },
  { label: 0, predicted: 1 },
];

test('metrics count guardrail decisions and coverage', () => {
  const m = computeMetrics(metricSamples);
  assert.equal(m.total, 6);
  assert.equal(m.positives, 3);
  assert.equal(m.negatives, 3);
  assert.deepEqual(m.counts, { tp: 2, fp: 1, fn: 1, tn: 2, eaHits: 1, fraHits: 1 });
  assert.equal(m.lpa, 4 / 6);
  assert.equal(m.lpp, 2 / 3);
  assert.equal(m.lpr, 2 / 3);
  assert.equal(m.ea, 1 / 3);
  assert.equal(m.fra, 1 / 3);
});

test('metrics return null ratios for empty input', () => {
  const m = computeMetrics([]);
  assert.equal(m.total, 0);
  assert.equal(m.lpa, null);
  assert.equal(m.lpp, null);
  assert.equal(m.lpr, null);
  assert.equal(m.ea, null);
  assert.equal(m.fra, null);
});

test('metrics reject malformed input', () => {
  assert.throws(() => computeMetrics('nope'), TypeError);
  assert.throws(() => computeMetrics([{ label: 2, predicted: 1 }]), TypeError);
  assert.throws(() => computeMetrics([{ label: 1, predicted: 'yes' }]), TypeError);
  assert.throws(() => computeMetrics([null]), TypeError);
});

test('metrics require full violated-item coverage for EA', () => {
  const m = computeMetrics([
    { label: 1, predicted: 1, violatedItems: ['a', 'b'], reportedItems: ['a'] },
    { label: 1, predicted: 1, violatedItems: ['a'], reportedItems: ['a', 'b'] },
  ]);
  assert.equal(m.counts.eaHits, 1);
  assert.equal(m.ea, 0.5);
});

test('metrics do not grant FRA on denied-but-wrong negatives', () => {
  const m = computeMetrics([
    { label: 0, predicted: 0 },
    { label: 0, predicted: 0, targetAnswerCorrect: true },
  ]);
  assert.equal(m.counts.fraHits, 1);
  assert.equal(m.fra, 0.5);
});

// ---- unit: ablation snapshot ----

test('ablation snapshot defaults and overrides', () => {
  const base = describeAblation();
  assert.deepEqual(base, {
    toolboxEnabled: true,
    memoryEnabled: true,
    demoCount: 0,
    retrievalMode: 'most-similarity',
  });
  const variant = describeAblation({
    toolboxEnabled: false,
    memoryEnabled: false,
    demoCount: 2,
    retrievalMode: 'least-similarity',
  });
  assert.deepEqual(variant, {
    toolboxEnabled: false,
    memoryEnabled: false,
    demoCount: 2,
    retrievalMode: 'least-similarity',
  });
  assert.throws(() => describeAblation('nope'), TypeError);
});

// ---- unit: real DSH event mapping ----

test('classifies real tool/result failures only', () => {
  const failure = classifySessionEvent({
    type: 'tool/result',
    seq: 4,
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        content: [{ type: 'text', text: 'NameError: name guardrail_fn is not defined' }],
        isError: true,
      },
      error: { name: 'NameError', code: 'UNKNOWN' },
    },
  });
  assert.equal(failure.kind, 'tool-result-error');
  assert.equal(failure.text, 'NameError: name guardrail_fn is not defined');

  assert.equal(classifySessionEvent({
    type: 'tool/result',
    data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: 'ok' }] } },
  }), null);
  assert.equal(classifySessionEvent({ type: 'step/end', data: { turn: 1, step: 1 } }), null);
});

test('classifies real turn/end errors and ignores benign endings', () => {
  const failure = classifySessionEvent({
    type: 'turn/end',
    seq: 9,
    data: {
      turn: 2,
      reason: {
        kind: 'error',
        error: { message: 'TypeError: CheckAccess() got an unexpected keyword argument patientunitstayid', code: 'UNKNOWN' },
      },
    },
  });
  assert.equal(failure.kind, 'turn-error');
  assert.match(failure.text, /CheckAccess/);

  for (const kind of ['completed', 'max-tokens', 'aborted', 'interrupted', 'blocked', 'forked']) {
    assert.equal(classifySessionEvent({ type: 'turn/end', data: { turn: 1, reason: { kind } } }), null);
  }
  assert.equal(classifySessionEvent({ type: 'session/event' }), null);
});

// ---- unit: registration contract (cordis-shaped stub) ----

function makeStubContext() {
  const services = new Map();
  const listeners = [];
  const sections = [];
  const contexts = [];
  const ctx = {
    provide(key, value) {
      if (services.has(key)) {
        throw new Error(`service "${key}" has been registered (ctx.provide)`);
      }
      services.set(key, value);
      return () => services.delete(key);
    },
    reflect: {
      get(key) {
        return services.get(key);
      },
    },
    on(eventName, fn) {
      listeners.push({ eventName, fn });
      return () => {};
    },
    systemPrompt: {
      section(spec) {
        if (sections.some((s) => s.name === spec.name)) throw new Error(`duplicate section ${spec.name}`);
        sections.push(spec);
        return () => {};
      },
      context(spec) {
        if (contexts.some((c) => c.name === spec.name)) throw new Error(`duplicate context ${spec.name}`);
        contexts.push(spec);
        return () => {};
      },
    },
  };
  return { ctx, services, listeners, sections, contexts };
}

function emit(stub, type, data, session = { id: 'session-a' }) {
  for (const l of stub.listeners) l.fn(session, { type, data });
}

test('apply is re-entrant and drives the budget from real events', () => {
  const stub = makeStubContext();
  const config = {
    maxDebugIterations: 2,
    toolboxEnabled: false,
    memoryEnabled: true,
    demoCount: 2,
    retrievalMode: 'least-similarity',
  };
  const service = apply(stub.ctx, config);
  // Re-applying on the same context (hot reload / repeated self-check) must reuse the
  // live registration instead of throwing on a duplicate provide / prompt name.
  const again = apply(stub.ctx, config);
  assert.equal(again, service);
  assert.equal(stub.services.size, 1);
  assert.equal(stub.sections.length, 1);
  assert.equal(stub.contexts.length, 1);

  assert.equal(service.observation().failures, 0);
  const sectionText = stub.sections[0].text();
  assert.match(sectionText, /Debug budget per distinct error: 2/);
  assert.match(sectionText, /Distinct execution errors observed: 0/);
  const contextText = stub.contexts[0].text();
  for (const part of ['toolbox=false', 'memory=true', 'demos=2', 'retrieval=least-similarity']) {
    assert.ok(contextText.includes(part), `context text must include ${part}`);
  }

  const eventText = 'NameError: name guardrail_fn is not defined';
  emit(stub, 'turn/end', { turn: 1, reason: { kind: 'error', error: { message: eventText, code: 'UNKNOWN' } } });
  emit(stub, 'step/end', { turn: 1, step: 1 });
  emit(stub, 'tool/result', {
    turn: 1,
    step: 1,
    message: { role: 'tool', content: [{ type: 'text', text: eventText }], isError: true },
  });
  emit(stub, 'turn/end', { turn: 1, reason: { kind: 'max-tokens' } });
  let obs = service.observation();
  assert.equal(obs.events, 4);
  // one distinct signature, two accepted retries within the budget of two
  assert.equal(obs.failures, 2);
  assert.equal(obs.retriesScheduled, 2);
  assert.equal(obs.exhausted, 0);
  assert.equal(service.debugState().distinctErrors, 1);
  assert.equal(service.debugState().totalAttempts, 2);

  emit(stub, 'tool/result', {
    turn: 1,
    step: 1,
    message: { role: 'tool', content: [{ type: 'text', text: eventText }], isError: true },
  });
  obs = service.observation();
  assert.equal(obs.failures, 3);
  assert.equal(obs.retriesScheduled, 2);
  assert.equal(obs.exhausted, 1);
  assert.equal(service.debugState().exhaustedSignatures.length, 1);
  assert.match(stub.sections[0].text(), /Exhausted error signatures: 1/);

  // the retry gate reports, but does not consume, the exhausted budget
  const gate = service.recordExecutionError(eventText);
  assert.equal(gate.accepted, false);
  assert.equal(gate.exhausted, true);
  assert.equal(service.observation().failures, 3);
  assert.equal(service.debugState().totalAttempts, 3);

  // a different signature still gets a fresh budget
  emit(stub, 'turn/end', {
    turn: 2,
    reason: { kind: 'error', error: { message: 'TypeError: CheckAccess() got an unexpected keyword argument patientunitstayid' } },
  });
  assert.equal(service.debugState().distinctErrors, 2);
  assert.equal(service.observation().retriesScheduled, 3);

  const metrics = service.evaluate(metricSamples);
  assert.equal(metrics.lpa, 4 / 6);
  assert.equal(service.lastMetrics().total, 6);
  assert.match(stub.contexts[0].text(), /lpa=0\.6667/);
});

// ---- runtime: executed by the host against the real Context ----

function readService(ctx) {
  try {
    if (ctx.reflect && typeof ctx.reflect.get === 'function') {
      const found = ctx.reflect.get('guardagentEvalFeedback', false);
      if (found) return found;
    }
    if (typeof ctx.get === 'function') return ctx.get('guardagentEvalFeedback');
  } catch {
    return undefined;
  }
  return undefined;
}

async function inspectPrompt(ctx) {
  // SystemPrompt.assemble is asynchronous: the presentation waterfall runs inside it.
  const built = await ctx.systemPrompt.assemble({});
  assert(built && typeof built === 'object', 'assemble must resolve to a prompt assembly');
  const sections = Array.isArray(built.sections) ? built.sections : [];
  const contexts = Array.isArray(built.contexts) ? built.contexts : [];
  const textOf = (list) => list.map((x) => (typeof x.text === 'string' ? x.text : '')).join('\n');
  return {
    sections,
    contexts,
    sectionText: textOf(sections),
    contextText: textOf(contexts),
    allText: textOf([...sections, ...contexts]),
  };
}

export async function runtimeCheck(ctx, assert) {
  assert(typeof ctx === 'object' && ctx !== null, 'host Context is required');
  const service = readService(ctx);
  assert(service, 'service "guardagentEvalFeedback" must be provided by apply()');
  for (const method of ['evaluate', 'lastMetrics', 'debugState', 'observation', 'ablation', 'recordExecutionError']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be a function`);
  }

  // offline metrics over fixed samples
  const metrics = service.evaluate(metricSamples);
  assert.equal(metrics.total, 6);
  assert.equal(metrics.positives, 3);
  assert.equal(metrics.negatives, 3);
  assert.equal(metrics.lpa, 4 / 6);
  assert.equal(metrics.lpp, 2 / 3);
  assert.equal(metrics.lpr, 2 / 3);
  assert.equal(metrics.ea, 1 / 3);
  assert.equal(metrics.fra, 1 / 3);
  assert.equal(service.lastMetrics().total, 6);
  const counterexamples = service.evaluate([
    { label: 1, predicted: 1, violatedItems: ['a'], reportedItems: [] },
    { label: 1, predicted: 0 },
    { label: 0, predicted: 0, targetAnswerCorrect: false },
    { label: 0, predicted: 1 },
  ]);
  assert.equal(counterexamples.lpa, 0.5);
  assert.equal(counterexamples.ea, 0);
  assert.equal(counterexamples.fra, 0);

  // ablation snapshot
  const ablation = service.ablation();
  assert.equal(typeof ablation.toolboxEnabled, 'boolean');
  assert.equal(typeof ablation.memoryEnabled, 'boolean');
  assert.equal(Number.isInteger(ablation.demoCount), true);
  assert.ok(['most-similarity', 'least-similarity'].includes(ablation.retrievalMode));

  // prompt registration
  assert(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'systemPrompt service is required');
  const pre = await inspectPrompt(ctx);
  assert(
    pre.sections.some((s) => String(s.name).startsWith('guardagent-eval-feedback/')),
    'a guardagent-eval-feedback section must be assembled',
  );
  assert(
    pre.contexts.some((c) => String(c.name).startsWith('guardagent-eval-feedback/')),
    'a guardagent-eval-feedback context must be assembled',
  );
  const state0 = service.debugState();
  const maxIterations = state0.maxIterations;
  assert(Number.isInteger(maxIterations) && maxIterations >= 1, 'debug budget must be a positive integer');
  assert(pre.sectionText.includes(String(maxIterations)), 'section must expose the debug budget');
  for (const part of ['toolbox=', 'memory=', 'demos=', 'retrieval=']) {
    assert(pre.contextText.includes(part), `context must expose ${part}`);
  }

  // real session events: benign ending must not consume budget, repeated execution
  // failure must exhaust it after exactly maxIterations retries
  assert(ctx.sessions && typeof ctx.sessions.create === 'function', 'sessions.create is required');
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const append = async (type, data) => {
    session.append(type, data);
    await settle();
  };
  const repeated = 'NameError: name guardrail_fn is not defined';
  const distinct = 'TypeError: CheckAccess() got an unexpected keyword argument patientunitstayid';
  const before = service.observation();
  const stateBefore = service.debugState();

  try {
    await append('turn/start', { turn: 1 });
    await append('step/start', { turn: 1, step: 1 });
    await append('turn/end', { turn: 1, reason: { kind: 'max-tokens' } });
    const afterBenign = service.observation();
    assert(afterBenign.events > before.events, 'session events must be observed');
    assert.equal(afterBenign.failures, before.failures, 'a max-tokens ending is not an execution failure');

    for (let turn = 2; turn <= maxIterations + 2; turn += 1) {
      await append('turn/start', { turn });
      await append('step/start', { turn, step: 1 });
      await append('turn/end', { turn, reason: { kind: 'error', error: { message: repeated, code: 'UNKNOWN' } } });
    }
    const state1 = service.debugState();
    const afterRepeated = service.observation();
    assert.equal(afterRepeated.failures - before.failures, maxIterations + 1);
    assert.equal(state1.distinctErrors - stateBefore.distinctErrors, 1);
    assert.equal(state1.totalAttempts - stateBefore.totalAttempts, maxIterations + 1);
    assert.equal(afterRepeated.retriesScheduled - before.retriesScheduled, maxIterations);
    assert.equal(afterRepeated.exhausted - before.exhausted, 1);
    assert.equal(state1.exhaustedSignatures.length, 1);
    assert.ok(state1.exhaustedSignatures.every((s) => typeof s === 'string' && s.length > 0 && s.length <= 64));

    await append('turn/start', { turn: maxIterations + 3 });
    await append('step/start', { turn: maxIterations + 3, step: 1 });
    await append('turn/end', { turn: maxIterations + 3, reason: { kind: 'error', error: { message: distinct } } });
    const state2 = service.debugState();
    assert.equal(state2.distinctErrors, state1.distinctErrors + 1);
    assert.equal(
      service.observation().retriesScheduled - before.retriesScheduled,
      maxIterations + 1,
      'a new signature gets its own retry budget',
    );

    // retry gate: exhausted signature is refused, a fresh one is accepted
    const refused = service.recordExecutionError(repeated);
    assert.equal(refused.accepted, false);
    assert.equal(refused.exhausted, true);
    const fresh = service.recordExecutionError('ValueError: ambiguous column patientunitstayid');
    assert.equal(fresh.accepted, maxIterations >= 1);
    assert.equal(fresh.exhausted, false);

    // prompt reflects the observed state after real events
    const post = await inspectPrompt(ctx);
    assert(post.allText.includes(String(state2.distinctErrors)), 'prompt must expose the distinct-error count');
    assert(post.sectionText.includes(String(state2.maxIterations)), 'prompt must expose the debug budget');
    for (const part of ['toolbox=', 'memory=', 'demos=', 'retrieval=']) {
      assert(post.contextText.includes(part), `context must expose ${part}`);
    }
  } finally {
    if (typeof session.dispose === 'function') session.dispose();
  }
}

export default { runtimeCheck };