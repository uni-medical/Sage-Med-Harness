// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateRequest, classifyOutcome, nextAction, createPipeline, runPipeline, describeState, apply, name, inject } from './index.mjs';

test('validateRequest accepts minimal request', () => {
  assert.deepEqual(validateRequest({ prompt: 'make a volcano plot' }), { ok: true, errors: [] });
});

test('validateRequest rejects empty prompt', () => {
  const r = validateRequest({ prompt: '   ' });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('prompt')));
});

test('validateRequest rejects negative maxRetries', () => {
  const r = validateRequest({ prompt: 'x', maxRetries: -1 });
  assert.equal(r.ok, false);
});

test('validateRequest rejects empty referenceImage', () => {
  const r = validateRequest({ prompt: 'x', referenceImage: '  ' });
  assert.equal(r.ok, false);
});

test('validateRequest rejects non-object', () => {
  assert.equal(validateRequest(null).ok, false);
  assert.equal(validateRequest([]).ok, false);
});

test('classifyOutcome maps execution failure', () => {
  assert.deepEqual(classifyOutcome('codeExecution', { ok: false, error: 'boom' }), { kind: 'executionError', reason: 'boom' });
});

test('classifyOutcome maps visual failure', () => {
  assert.deepEqual(classifyOutcome('imageChecking', { ok: false, error: 'axes swapped' }), { kind: 'visualError', reason: 'axes swapped' });
});

test('classifyOutcome rejects malformed result', () => {
  assert.equal(classifyOutcome('codeExecution', {}).kind, 'invalid');
  assert.equal(classifyOutcome('codeExecution', null).kind, 'invalid');
});

test('nextAction advances on success', () => {
  const state = { stage: 'codeExecution', status: 'running', retries: 0, maxRetries: 2 };
  assert.deepEqual(nextAction(state, { kind: 'ok' }), { type: 'advance', to: 'imageChecking' });
});

test('nextAction retries on execution error below budget', () => {
  const state = { stage: 'codeExecution', status: 'running', retries: 0, maxRetries: 2 };
  assert.deepEqual(nextAction(state, { kind: 'executionError', reason: 'e' }), { type: 'retry', to: 'codeDebugging', retries: 1, reason: 'e' });
});

test('nextAction fails when retry budget exhausted', () => {
  const state = { stage: 'imageChecking', status: 'running', retries: 2, maxRetries: 2 };
  assert.deepEqual(nextAction(state, { kind: 'visualError', reason: 'v' }), { type: 'finish', status: 'failed', reason: 'v' });
});

test('nextAction finishes on successful image check', () => {
  const state = { stage: 'imageChecking', status: 'running', retries: 0, maxRetries: 1 };
  assert.deepEqual(nextAction(state, { kind: 'ok' }), { type: 'finish', status: 'succeeded' });
});

test('createPipeline starts at dataValidation without image', () => {
  const p = createPipeline({ prompt: 'p' });
  assert.equal(p.stage, 'dataValidation');
  assert.equal(p.maxRetries, 3);
});

test('createPipeline starts at imageUnderstanding with image', () => {
  const p = createPipeline({ prompt: 'p', referenceImage: 'img' });
  assert.equal(p.stage, 'imageUnderstanding');
});

test('createPipeline throws on invalid request', () => {
  assert.throws(() => createPipeline({ prompt: '' }), /invalid pipeline request/);
});

test('runPipeline succeeds through full happy path', async () => {
  const state = createPipeline({ prompt: 'p' });
  const calls = [];
  const handlers = {};
  for (const s of ['dataValidation', 'planGeneration', 'codeGeneration', 'codeExecution', 'imageChecking']) {
    handlers[s] = async () => { calls.push(s); return { ok: true }; };
  }
  await runPipeline(state, handlers);
  assert.equal(state.status, 'succeeded');
  assert.deepEqual(calls, ['dataValidation', 'planGeneration', 'codeGeneration', 'codeExecution', 'imageChecking']);
});

test('runPipeline retries after execution error then succeeds', async () => {
  const state = createPipeline({ prompt: 'p', maxRetries: 2 });
  let execCount = 0;
  const handlers = {
    dataValidation: async () => ({ ok: true }),
    planGeneration: async () => ({ ok: true }),
    codeGeneration: async () => ({ ok: true }),
    codeExecution: async () => { execCount += 1; return execCount === 1 ? { ok: false, error: 'syntax' } : { ok: true }; },
    codeDebugging: async () => ({ ok: true }),
    imageChecking: async () => ({ ok: true }),
  };
  await runPipeline(state, handlers);
  assert.equal(state.status, 'succeeded');
  assert.equal(state.retries, 1);
  assert.equal(execCount, 2);
});

test('runPipeline fails when retries exhausted', async () => {
  const state = createPipeline({ prompt: 'p', maxRetries: 1 });
  const handlers = {
    dataValidation: async () => ({ ok: true }),
    planGeneration: async () => ({ ok: true }),
    codeGeneration: async () => ({ ok: true }),
    codeExecution: async () => ({ ok: true }),
    codeDebugging: async () => ({ ok: true }),
    imageChecking: async () => ({ ok: false, error: 'bad colors' }),
  };
  await runPipeline(state, handlers);
  assert.equal(state.status, 'failed');
  assert.equal(state.retries, 1);
});

test('runPipeline fails on missing handler', async () => {
  const state = createPipeline({ prompt: 'p' });
  await runPipeline(state, {});
  assert.equal(state.status, 'failed');
  assert.match(state.lastReason, /missing handler/);
});

test('runPipeline treats thrown handler as failure', async () => {
  const state = createPipeline({ prompt: 'p', maxRetries: 0 });
  const handlers = {
    dataValidation: async () => ({ ok: true }),
    planGeneration: async () => ({ ok: true }),
    codeGeneration: async () => ({ ok: true }),
    codeExecution: async () => { throw new Error('crash'); },
  };
  await runPipeline(state, handlers);
  assert.equal(state.status, 'failed');
  assert.match(state.lastReason, /crash/);
});

test('runPipeline fails on step budget and keeps history bounded', async () => {
  const state = createPipeline({ prompt: 'p' });
  const calls = [];
  const handlers = {
    dataValidation: async () => { calls.push('dataValidation'); return { ok: true }; },
    planGeneration: async () => { calls.push('planGeneration'); return { ok: true }; },
    codeGeneration: async () => { calls.push('codeGeneration'); return { ok: true }; },
    codeExecution: async () => ({ ok: true }),
    imageChecking: async () => ({ ok: true }),
  };
  await runPipeline(state, handlers, { maxSteps: 2 });
  assert.equal(state.status, 'failed');
  assert.match(state.lastReason, /step budget/);
  assert.deepEqual(calls, ['dataValidation', 'planGeneration']);
});

test('describeState renders summary', () => {
  const p = createPipeline({ prompt: 'p' });
  assert.match(describeState(p), /stage=dataValidation/);
});

function fakeCtx() {
  const provided = {};
  const contexts = [];
  return {
    provided,
    contexts,
    ctx: {
      provide: (k, v) => { provided[k] = v; },
      systemPrompt: { context: (c) => contexts.push(c) },
    },
  };
}

test('apply registers service and prompt context', () => {
  const { provided, contexts, ctx } = fakeCtx();
  const svc = apply(ctx, { maxRetries: 5 });
  assert.equal(provided.ggplotAgentPipeline, svc);
  assert.equal(svc.defaultMaxRetries, 5);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'ggplotAgentPipeline:state');
  assert.equal(contexts[0].order, 40);
  assert.equal(typeof contexts[0].text, 'function');
  assert.match(contexts[0].text(), /idle/);
});

test('apply rejects missing ctx', () => {
  assert.throws(() => apply(null), /ctx is required/);
});

test('exports name and inject', () => {
  assert.equal(name, 'ggplot-agent-pipeline');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('prompt context describes the pipeline created last and drops the previous one', () => {
  const { contexts, ctx } = fakeCtx();
  const svc = apply(ctx);
  const text = () => contexts[0].text();
  assert.equal(svc.current, null);
  assert.match(text(), /idle/);
  const first = svc.create({ prompt: 'a' });
  assert.equal(svc.current, first);
  assert.equal(text(), `Visualization pipeline: ${describeState(first)}`);
  const second = svc.create({ prompt: 'b', referenceImage: 'ref.png' });
  assert.equal(svc.current, second);
  assert.match(text(), /stage=imageUnderstanding/);
  assert.ok(!text().includes(describeState(first)), 'a superseded pipeline must not stay injected');
  assert.notEqual(text(), `Visualization pipeline: ${describeState(first)}`);
});

test('prompt context tracks the running stage and its terminal state', async () => {
  const { contexts, ctx } = fakeCtx();
  const svc = apply(ctx);
  const text = () => contexts[0].text();
  const state = svc.create({ prompt: 'p', maxRetries: 1 });
  const duringRun = [];
  const handlers = {
    dataValidation: async () => ({ ok: true }),
    planGeneration: async () => ({ ok: true }),
    codeGeneration: async () => ({ ok: true }),
    codeExecution: async () => { duringRun.push(text()); return { ok: false, error: 'syntax error' }; },
    codeDebugging: async () => { duringRun.push(text()); return { ok: true }; },
  };
  await svc.run(state, handlers);
  assert.equal(state.status, 'failed');
  assert.equal(duringRun.length, 3, 'both codeExecution attempts and the debug step must run');
  for (const seen of duringRun) {
    assert.match(seen, /status=running/, 'mid-run assembly must show the live running pipeline');
  }
  assert.equal(svc.current, state);
  assert.equal(text(), `Visualization pipeline: ${describeState(state)}`);
  assert.match(text(), /stage=codeExecution status=failed retries=1\/1/);
});

test('rejected create leaves the previously active pipeline in place', () => {
  const { contexts, ctx } = fakeCtx();
  const svc = apply(ctx);
  const good = svc.create({ prompt: 'p' });
  assert.throws(() => svc.create({ prompt: '   ' }), /invalid pipeline request/);
  assert.throws(() => svc.create({ prompt: 'p', maxRetries: -1 }), /invalid pipeline request/);
  assert.throws(() => svc.create({ prompt: 'p', referenceImage: '  ' }), /invalid pipeline request/);
  assert.equal(svc.current, good);
  assert.equal(contexts[0].text(), `Visualization pipeline: ${describeState(good)}`);
});

test('re-running a terminal pipeline does not steal the prompt context', async () => {
  const { contexts, ctx } = fakeCtx();
  const svc = apply(ctx);
  const live = svc.create({ prompt: 'live', maxRetries: 0 });
  const handlers = {
    dataValidation: async () => ({ ok: true }),
    planGeneration: async () => ({ ok: true }),
    codeGeneration: async () => ({ ok: true }),
    codeExecution: async () => ({ ok: true }),
    imageChecking: async () => ({ ok: true }),
  };
  await svc.run(live, handlers);
  assert.equal(live.status, 'succeeded');
  const older = svc.create({ prompt: 'older', maxRetries: 0 });
  let driven = 0;
  await svc.run(older, { dataValidation: async () => { driven += 1; return { ok: true }; } });
  assert.equal(older.status, 'failed');
  assert.equal(svc.current, older);
  // Re-running the finished pipeline is a no-op for the stage machine and must
  // not move the model-visible context back to that older state.
  await svc.run(live, { dataValidation: async () => { throw new Error('must not rerun'); } });
  assert.equal(live.status, 'succeeded');
  assert.equal(svc.current, older);
  assert.equal(contexts[0].text(), `Visualization pipeline: ${describeState(older)}`);
  const earlier = svc.create({ prompt: 'earlier' });
  await svc.run(earlier, handlers);
  assert.equal(svc.current, earlier);
  assert.ok(!contexts[0].text().includes(describeState(older)));
});

test('a run superseded by a newer pipeline does not publish its terminal state', async () => {
  const { contexts, ctx } = fakeCtx();
  const svc = apply(ctx);
  const first = svc.create({ prompt: 'first', maxRetries: 0 });
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const firstRun = svc.run(first, {
    dataValidation: async () => { started(); await gate; return { ok: true }; },
    planGeneration: async () => ({ ok: true }),
    codeGeneration: async () => ({ ok: true }),
    codeExecution: async () => ({ ok: true }),
    imageChecking: async () => ({ ok: true }),
  });
  await startedPromise;
  const second = svc.create({ prompt: 'second' });
  assert.equal(svc.current, second);
  release();
  await firstRun;
  assert.equal(first.status, 'succeeded');
  assert.equal(svc.current, second, 'a superseded run must not overwrite the current pipeline');
  assert.equal(contexts[0].text(), `Visualization pipeline: ${describeState(second)}`);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx is required');
  // Read the registered service exactly as the host exposes it; the context
  // property is a per-context proxy, not the service identity.
  let svc;
  try {
    if (ctx.reflect && typeof ctx.reflect.get === 'function') svc = ctx.reflect.get('ggplotAgentPipeline');
  } catch {
    svc = undefined;
  }
  if (svc === undefined || svc === null) svc = ctx.ggplotAgentPipeline;
  assert.ok(svc, 'ggplotAgentPipeline service must be registered');
  assert.equal(typeof svc.create, 'function');
  assert.equal(typeof svc.run, 'function');
  assert.equal(typeof svc.describe, 'function');
  assert.deepEqual(svc.stages, ['imageUnderstanding', 'dataValidation', 'planGeneration', 'codeGeneration', 'codeExecution', 'codeDebugging', 'imageChecking']);

  const canAssemble = Boolean(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function');
  const ownContextText = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    const own = (assembled.contexts || []).filter((c) => typeof c?.name === 'string' && c.name.startsWith('ggplotAgentPipeline'));
    assert.equal(own.length, 1, 'exactly one ggplotAgentPipeline prompt context must be assembled');
    assert.equal(typeof own[0].text, 'string');
    return own[0].text;
  };

  const state = svc.create({ prompt: 'volcano plot', maxRetries: 1 });
  assert.equal(state.stage, 'dataValidation');

  const calls = [];
  const liveTexts = [];
  const handlers = {
    dataValidation: async () => { calls.push('dataValidation'); return { ok: true }; },
    planGeneration: async () => { calls.push('planGeneration'); return { ok: true }; },
    codeGeneration: async () => { calls.push('codeGeneration'); return { ok: true }; },
    codeExecution: async () => {
      calls.push('codeExecution');
      if (canAssemble) liveTexts.push(await ownContextText());
      return { ok: false, error: 'syntax error' };
    },
    codeDebugging: async () => {
      calls.push('codeDebugging');
      if (canAssemble) liveTexts.push(await ownContextText());
      return { ok: true };
    },
    imageChecking: async () => { calls.push('imageChecking'); return { ok: true }; },
  };
  await svc.run(state, handlers);
  assert.equal(state.status, 'failed');
  assert.equal(state.retries, 1);
  assert.deepEqual(calls, ['dataValidation', 'planGeneration', 'codeGeneration', 'codeExecution', 'codeDebugging', 'codeExecution']);
  if (canAssemble) {
    assert.equal(liveTexts.length, 3, 'every execution/debug handler must observe the live pipeline');
    for (const seen of liveTexts) {
      assert.match(seen, /status=running/, 'a running pipeline must never render as idle');
      assert.ok(!/\bidle\b/.test(seen), 'a live pipeline must not render idle');
    }
    assert.match(liveTexts[0], /stage=codeExecution/);
    assert.match(liveTexts[1], /stage=codeDebugging/);
    assert.match(liveTexts[2], /stage=codeExecution/);
  }

  assert.throws(() => svc.create({ prompt: '' }), /invalid pipeline request/);

  const okState = svc.create({ prompt: 'ok', maxRetries: 0 });
  const okHandlers = {
    dataValidation: async () => ({ ok: true }),
    planGeneration: async () => ({ ok: true }),
    codeGeneration: async () => ({ ok: true }),
    codeExecution: async () => ({ ok: true }),
    imageChecking: async () => ({ ok: true }),
  };
  await svc.run(okState, okHandlers);
  assert.equal(okState.status, 'succeeded');

  // A terminal pipeline is done: re-running it is a no-op that must not call
  // handlers or pull the model-visible context back to the older state.
  let rerunCalls = 0;
  await svc.run(state, { dataValidation: async () => { rerunCalls += 1; return { ok: true }; } });
  assert.equal(rerunCalls, 0, 'a terminal pipeline must not re-run handlers');
  assert.equal(state.status, 'failed');

  if (canAssemble) {
    const text = await ownContextText();
    assert.ok(text.includes('Visualization pipeline'), 'pipeline context must appear in assembled prompt');
    assert.ok(text.includes(describeState(okState)), 'prompt context must describe the latest pipeline');
    assert.ok(!text.includes(describeState(state)), 'a superseded pipeline state must not stay injected');
    const occurrences = text.split(describeState(okState)).length - 1;
    assert.equal(occurrences, 1, 'the pipeline state must be injected exactly once per assembled prompt');
  }
}