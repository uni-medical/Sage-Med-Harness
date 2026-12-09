// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  normalizeConfig,
  createDialogueState,
  selectNextSpeaker,
  recordTurn,
  recordFailure,
  validateCompletion,
  renderTranscript,
  renderDialogueContext,
  apply,
} from './index.mjs';

const SERVICE = 'medOrchestrationManagerDialogueService';
const CONTEXT = 'medOrchestrationManagerDialogueState';
const DEFAULT_ORDER = [
  'content-critic',
  'dynamic-search',
  'knowledge-retrieval',
  'medication-verification',
  'suggestion-summarizer',
];

/** Minimal registry double for pure registration tests; the real host check below uses the live profile. */
function createRegistryDouble() {
  const services = new Map();
  const contexts = new Map();
  return {
    services,
    contexts,
    ctx: {
      reflect: {
        get(serviceName, includeInactive) {
          if (!includeInactive && services.size === 0) return undefined;
          return services.get(serviceName);
        },
      },
      provide(serviceName, value) {
        if (services.has(serviceName)) {
          throw new Error(`service "${serviceName}" has been registered`);
        }
        services.set(serviceName, value);
      },
      systemPrompt: {
        context(spec) {
          if (contexts.has(spec.name)) {
            throw new Error(`prompt context "${spec.name}" is already registered`);
          }
          contexts.set(spec.name, spec);
          return () => contexts.delete(spec.name);
        },
      },
    },
  };
}

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeConfig applies defaults', () => {
  const cfg = normalizeConfig(undefined);
  assert.deepEqual(cfg.speakerOrder, DEFAULT_ORDER);
  assert.equal(cfg.maxSteps, 5);
  assert.equal(cfg.maxRetriesPerStep, 1);
  assert.equal(cfg.tokenBudget, null);
  assert.equal(cfg.requireFinalSummarizer, true);
});

test('normalizeConfig rejects duplicate roles', () => {
  assert.throws(() => normalizeConfig({ speakerOrder: ['a', 'a'] }), /duplicate/);
});

test('normalizeConfig rejects empty order', () => {
  assert.throws(() => normalizeConfig({ speakerOrder: [] }), /non-empty/);
});

test('normalizeConfig rejects negative maxSteps', () => {
  assert.throws(() => normalizeConfig({ maxSteps: -1 }), /non-negative/);
});

test('selectNextSpeaker returns first role initially', () => {
  const state = createDialogueState({ speakerOrder: ['x', 'y'] });
  assert.deepEqual(selectNextSpeaker(state), { ok: true, speaker: 'x' });
});

test('recordTurn broadcasts to all other agents', () => {
  const state = createDialogueState({ speakerOrder: ['x', 'y', 'z'] });
  const next = recordTurn(state, { speaker: 'x', output: 'hello', tokens: 3 });
  assert.equal(next.turns.length, 1);
  assert.equal(next.tokensUsed, 3);
  assert.deepEqual(
    next.turns[0].broadcast.map((b) => b.recipient),
    ['y', 'z'],
  );
  assert.equal(next.turns[0].broadcast[0].from, 'x');
  assert.equal(next.turns[0].broadcast[0].output, 'hello');
});

test('recordTurn rejects speaker mismatch', () => {
  const state = createDialogueState({ speakerOrder: ['x', 'y'] });
  assert.throws(() => recordTurn(state, { speaker: 'y', output: 'o' }), /speaker mismatch/);
});

test('recordTurn rejects empty output', () => {
  const state = createDialogueState({ speakerOrder: ['x'] });
  assert.throws(() => recordTurn(state, { speaker: 'x', output: '   ' }), /non-empty/);
});

test('recordTurn stops at maxSteps', () => {
  let state = createDialogueState({ speakerOrder: ['x', 'y'], maxSteps: 1 });
  state = recordTurn(state, { speaker: 'x', output: 'o' });
  assert.equal(state.status, 'stopped');
  assert.equal(state.stopReason, 'max-steps-reached');
  assert.equal(selectNextSpeaker(state).ok, false);
});

test('recordTurn enforces token budget', () => {
  const state = createDialogueState({ speakerOrder: ['x', 'y'], tokenBudget: 5 });
  assert.throws(() => recordTurn(state, { speaker: 'x', output: 'o', tokens: 6 }), /token budget/);
});

test('recordTurn stops when token budget reached', () => {
  let state = createDialogueState({ speakerOrder: ['x', 'y'], tokenBudget: 5 });
  state = recordTurn(state, { speaker: 'x', output: 'o', tokens: 5 });
  assert.equal(state.status, 'stopped');
  assert.equal(state.stopReason, 'token-budget-exhausted');
});

test('recordFailure marks failed after retry limit', () => {
  const state = createDialogueState({ speakerOrder: ['x', 'y'], maxRetriesPerStep: 1 });
  const once = recordFailure(state, { speaker: 'x', reason: 'empty-output' });
  assert.equal(once.status, 'running');
  assert.equal(once.retries, 1);
  const twice = recordFailure(once, { speaker: 'x', reason: 'empty-output' });
  assert.equal(twice.status, 'failed');
  assert.equal(twice.stopReason, 'retry-limit-exceeded');
  assert.equal(twice.failures.length, 2);
});

test('validateCompletion requires final summarizer', () => {
  const state = createDialogueState({ speakerOrder: ['x', 'suggestion-summarizer'], maxSteps: 1 });
  const done = recordTurn(state, { speaker: 'x', output: 'o' });
  assert.deepEqual(validateCompletion(done), {
    ok: false,
    reason: 'final speaker must be suggestion-summarizer',
  });
});

test('validateCompletion passes when final summarizer spoke', () => {
  let state = createDialogueState({ speakerOrder: ['x', 'suggestion-summarizer'], maxSteps: 2 });
  state = recordTurn(state, { speaker: 'x', output: 'o' });
  state = recordTurn(state, { speaker: 'suggestion-summarizer', output: 'final' });
  assert.deepEqual(validateCompletion(state), { ok: true });
});

test('renderTranscript formats turns', () => {
  let state = createDialogueState({ speakerOrder: ['x', 'suggestion-summarizer'], maxSteps: 2 });
  state = recordTurn(state, { speaker: 'x', output: 'critique' });
  assert.match(renderTranscript(state), /\[step 0\] x: critique/);
});

test('renderDialogueContext reflects live status and next speaker', () => {
  let state = createDialogueState({ speakerOrder: ['x', 'suggestion-summarizer'], maxSteps: 2, tokenBudget: 10 });
  state = recordTurn(state, { speaker: 'x', output: 'critique', tokens: 4 });
  const running = renderDialogueContext(state);
  assert.match(running, /Status: running/);
  assert.match(running, /Next speaker: suggestion-summarizer/);
  assert.match(running, /Tokens used: 4\/10/);
  state = recordTurn(state, { speaker: 'suggestion-summarizer', output: 'final', tokens: 4 });
  const stopped = renderDialogueContext(state);
  assert.match(stopped, /Status: stopped \(max-steps-reached\)/);
  assert.match(stopped, /Next speaker: none \(dialogue is stopped\)/);
  assert.notEqual(running, stopped);
});

test('apply registers service and prompt context', () => {
  const host = createRegistryDouble();
  const service = apply(host.ctx, { speakerOrder: ['x', 'y'], maxSteps: 2 });
  assert.equal(host.services.get(SERVICE), service);
  assert.ok(host.contexts.has(CONTEXT));
  assert.deepEqual(service.nextSpeaker(), { ok: true, speaker: 'x' });
  const context = host.contexts.get(CONTEXT);
  assert.match(context.text(), /Next speaker: x/);
  service.submitTurn({ speaker: 'x', output: 'critique', tokens: 2 });
  assert.match(context.text(), /\[step 0\] x: critique/, 'context text must read live state');
});

test('apply is idempotent on a live context', () => {
  const host = createRegistryDouble();
  const first = apply(host.ctx);
  const second = apply(host.ctx, { speakerOrder: ['only'], maxSteps: 1 });
  assert.equal(second, first, 're-applying must reuse the registered service');
  assert.equal(host.services.size, 1);
  assert.equal(host.contexts.size, 1, 're-applying must not duplicate the prompt context');
  assert.deepEqual(first.reset().config.speakerOrder, DEFAULT_ORDER);
});

/**
 * Real DSH host self-check: uses the installed plugin instance and the live
 * prompt registry. It never re-applies a second copy of the plugin; it only
 * proves that applying the already-loaded plugin again is idempotent.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'runtimeCheck requires the real host context');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `installed plugin must register ${SERVICE} on the real profile`);
  for (const method of ['getState', 'reset', 'nextSpeaker', 'submitTurn', 'submitFailure', 'validate', 'transcript']) {
    assert.equal(typeof service[method], 'function', `service must expose ${method}()`);
  }

  // Regression for the original native-contract failure: the loaded plugin must
  // tolerate a repeated application on the live context.
  assert.equal(apply(ctx), service, 're-applying the loaded plugin must reuse the live service');

  // The installed instance still runs the full manager state machine.
  const initial = service.reset();
  assert.deepEqual(initial.config.speakerOrder, DEFAULT_ORDER);
  assert.equal(initial.status, 'running');
  assert.equal(initial.step, 0);
  assert.deepEqual(service.nextSpeaker(), { ok: true, speaker: 'content-critic' });

  const critique = 'record the anticoagulant by name';
  const afterFirst = service.submitTurn({ speaker: 'content-critic', output: critique, tokens: 9 });
  assert.equal(afterFirst.step, 1);
  assert.equal(afterFirst.tokensUsed, 9);
  assert.deepEqual(
    afterFirst.turns[0].broadcast.map((item) => item.recipient),
    ['dynamic-search', 'knowledge-retrieval', 'medication-verification', 'suggestion-summarizer'],
  );
  assert.deepEqual(service.nextSpeaker(), { ok: true, speaker: 'dynamic-search' });

  assert.throws(() => service.submitTurn({ speaker: 'content-critic', output: 'again' }), /speaker mismatch/);
  assert.throws(() => service.submitTurn({ speaker: 'dynamic-search', output: '   ' }), /non-empty/);
  assert.equal(service.getState().turns.length, 1, 'rejected turns must not change state');

  // Real prompt assembly must expose the live dialogue state as dynamic context.
  const runningAssembly = await ctx.systemPrompt.assemble({});
  const runningContext = (runningAssembly.contexts || []).find((entry) => entry.name === CONTEXT);
  assert.ok(runningContext, `real assemble must include ${CONTEXT}`);
  assert.match(runningContext.text, /Next speaker: dynamic-search/);
  assert.match(runningContext.text, /\[step 0\] content-critic: record the anticoagulant by name/);

  // Deterministic termination must change that same context entry.
  service.reset({ speakerOrder: ['content-critic', 'suggestion-summarizer'], maxSteps: 1, tokenBudget: 50 });
  const stopped = service.submitTurn({ speaker: 'content-critic', output: 'single step', tokens: 2 });
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.stopReason, 'max-steps-reached');
  assert.deepEqual(service.validate(), { ok: false, reason: 'final speaker must be suggestion-summarizer' });
  const stoppedAssembly = await ctx.systemPrompt.assemble({});
  const stoppedContext = (stoppedAssembly.contexts || []).find((entry) => entry.name === CONTEXT);
  assert.ok(stoppedContext, 'the same dynamic context must still assemble after termination');
  assert.match(stoppedContext.text, /Status: stopped \(max-steps-reached\)/);
  assert.notEqual(runningContext.text, stoppedContext.text, 'context text must follow state, not a static prompt');

  // A complete two-step dialogue including the final summarizer validates, then refuses more turns.
  service.reset({ speakerOrder: ['content-critic', 'suggestion-summarizer'], maxSteps: 2, tokenBudget: 50 });
  service.submitTurn({ speaker: 'content-critic', output: 'critique', tokens: 2 });
  const finalTurn = service.submitTurn({ speaker: 'suggestion-summarizer', output: 'final list', tokens: 2 });
  assert.equal(finalTurn.stopReason, 'max-steps-reached');
  assert.deepEqual(service.validate(), { ok: true });
  assert.equal(service.nextSpeaker().ok, false);
  assert.throws(() => service.submitTurn({ speaker: 'content-critic', output: 'late' }), /cannot record turn/);

  service.reset();
}