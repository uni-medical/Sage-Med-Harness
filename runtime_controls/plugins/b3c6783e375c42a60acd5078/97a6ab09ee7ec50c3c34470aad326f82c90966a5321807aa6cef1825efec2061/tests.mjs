// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  name,
  inject,
  apply,
  toErrorRecord,
  renderFeedback,
  appendFeedback,
  shouldContinue,
  runGraphStage,
  runCodeStage,
  runPipeline,
  createOrchestrator,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'epi-agent-two-stage-orchestrator');
  // systemPrompt must be injected: apply() registers the plan section, and a plugin
  // fiber that touches an uninjected service is rejected by the host at activation.
  assert.deepEqual(inject, ['agents', 'systemPrompt']);
});

test('toErrorRecord normalizes strings, Errors and null', () => {
  assert.deepEqual(toErrorRecord('graph', 'boom'), { stage: 'graph', message: 'boom', stack: null });
  const err = new Error('bad');
  const rec = toErrorRecord('code', err);
  assert.equal(rec.stage, 'code');
  assert.equal(rec.message, 'bad');
  assert.equal(typeof rec.stack, 'string');
  assert.deepEqual(toErrorRecord('code', null), { stage: 'code', message: 'unknown error', stack: null });
  assert.throws(() => toErrorRecord('other', 'x'), RangeError);
});

test('renderFeedback is deterministic and bounded', () => {
  assert.equal(renderFeedback([]), '');
  const text = renderFeedback([
    { stage: 'graph', message: 'missing waning' },
    { stage: 'code', message: 'NaN in state' },
  ]);
  assert.equal(text, '[1] (graph) missing waning\n[2] (code) NaN in state');
  const long = renderFeedback([{ stage: 'code', message: 'x'.repeat(50) }], 20);
  assert.ok(long.length <= 20 + 40, 'bounded output must stay within the limit plus the truncation marker');
  assert.ok(long.startsWith('[1] (code) x'), 'bounded output keeps the record prefix');
  assert.ok(long.includes('truncated'), 'bounded output must report truncation instead of silently losing text');
  const tiny = renderFeedback([{ stage: 'code', message: 'y'.repeat(50) }], 5);
  assert.ok(tiny.length <= 5 + 40, 'a budget smaller than the record prefix still stays bounded');
  assert.ok(tiny.includes('truncated'), 'a budget smaller than the record prefix still reports truncation');
  assert.throws(() => renderFeedback('nope'), TypeError);
  assert.throws(() => renderFeedback([], 0), RangeError);
});

test('appendFeedback leaves base untouched when empty', () => {
  assert.equal(appendFeedback('base', ''), 'base');
  assert.equal(appendFeedback('base', 'fb'), 'base\n\n--- verification feedback ---\nfb');
  assert.throws(() => appendFeedback(1, ''), TypeError);
});

test('shouldContinue respects budget', () => {
  assert.equal(shouldContinue(0, 1), true);
  assert.equal(shouldContinue(1, 1), false);
  assert.equal(shouldContinue(2, 3), true);
  assert.throws(() => shouldContinue(-1, 3), RangeError);
  assert.throws(() => shouldContinue(1, 0), RangeError);
});

test('runGraphStage stops on first verified graph', async () => {
  const seen = [];
  const result = await runGraphStage(
    {
      async generateGraph({ attempt, prompt }) {
        seen.push({ attempt, prompt });
        return { attempt };
      },
      async verifyGraph({ attempt }) {
        return attempt === 2 ? { ok: true } : { ok: false, issues: [`issue-${attempt}`] };
      },
    },
    { prompt: 'P', limits: { maxGraphAttempts: 5 } },
  );
  assert.equal(result.ok, true);
  assert.equal(result.stopReason, 'graph-verified');
  assert.equal(result.attempts.length, 2);
  assert.equal(seen[0].prompt, 'P');
  assert.ok(seen[1].prompt.includes('issue-1'));
});

test('runGraphStage exhausts budget and reports reason', async () => {
  const result = await runGraphStage(
    {
      async generateGraph() {
        return {};
      },
      async verifyGraph() {
        return { ok: false, issues: ['always bad'] };
      },
    },
    { limits: { maxGraphAttempts: 3 } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.stopReason, 'graph-budget-exhausted');
  assert.equal(result.attempts.length, 3);
  assert.equal(result.graph, null);
});

test('runGraphStage converts generator throw into feedback', async () => {
  let calls = 0;
  const result = await runGraphStage(
    {
      async generateGraph() {
        calls += 1;
        if (calls === 1) throw new Error('syntax');
        return {};
      },
      async verifyGraph() {
        return { ok: true };
      },
    },
    { limits: { maxGraphAttempts: 2 } },
  );
  assert.equal(result.ok, true);
  assert.equal(result.attempts[0].status, 'generation-error');
  assert.equal(result.attempts[1].status, 'verified');
});

test('runCodeStage retries on execution failure with error trace', async () => {
  const prompts = [];
  const result = await runCodeStage(
    {
      async generateCode({ attempt, prompt }) {
        prompts.push(prompt);
        return `code-${attempt}`;
      },
      async executeCode({ attempt }) {
        if (attempt < 3) return { ok: false, error: new Error(`fail-${attempt}`) };
        return { ok: true, result: { loss: 0.1 } };
      },
    },
    { prompt: 'C', graph: { g: 1 }, limits: { maxCodeAttempts: 4 } },
  );
  assert.equal(result.ok, true);
  assert.equal(result.stopReason, 'code-executed');
  assert.deepEqual(result.result, { loss: 0.1 });
  assert.ok(prompts[1].includes('fail-1'));
  assert.ok(prompts[2].includes('fail-2'));
});

test('runCodeStage exhausts budget', async () => {
  const result = await runCodeStage(
    {
      async generateCode() {
        return 'x';
      },
      async executeCode() {
        return { ok: false, error: 'nope' };
      },
    },
    { limits: { maxCodeAttempts: 2 } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.stopReason, 'code-budget-exhausted');
  assert.equal(result.attempts.length, 2);
});

test('runPipeline skips code stage when graph fails', async () => {
  let codeCalls = 0;
  const result = await runPipeline(
    {
      async generateGraph() {
        return {};
      },
      async verifyGraph() {
        return { ok: false, issues: ['bad'] };
      },
      async generateCode() {
        codeCalls += 1;
        return 'x';
      },
      async executeCode() {
        return { ok: true };
      },
    },
    { limits: { maxGraphAttempts: 1, maxCodeAttempts: 1 } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.stopReason, 'graph-budget-exhausted');
  assert.equal(result.codeStage, null);
  assert.equal(codeCalls, 0);
});

test('runPipeline runs validation hook and reports failure', async () => {
  const result = await runPipeline(
    {
      async generateGraph() {
        return {};
      },
      async verifyGraph() {
        return { ok: true };
      },
      async generateCode() {
        return 'x';
      },
      async executeCode() {
        return { ok: true, result: 1 };
      },
      async calibrateAndValidate() {
        return { ok: false, issues: ['mass imbalance'] };
      },
    },
    { limits: { maxGraphAttempts: 1, maxCodeAttempts: 1 } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.stopReason, 'validation-failed');
  assert.deepEqual(result.validation.issues, ['mass imbalance']);
});

test('runPipeline succeeds end to end', async () => {
  const result = await runPipeline(
    {
      async generateGraph() {
        return { nodes: ['S', 'E', 'I', 'R'] };
      },
      async verifyGraph() {
        return { ok: true };
      },
      async generateCode() {
        return 'sim';
      },
      async executeCode() {
        return { ok: true, result: { loss: 0.01 } };
      },
      async calibrateAndValidate() {
        return { ok: true };
      },
    },
    { limits: { maxGraphAttempts: 2, maxCodeAttempts: 2 } },
  );
  assert.equal(result.ok, true);
  assert.equal(result.stopReason, 'validated');
});

test('createOrchestrator records runs and rejects bad limits', async () => {
  const orch = createOrchestrator({ limits: { maxGraphAttempts: 1, maxCodeAttempts: 1 } });
  const out = await orch.run(
    {
      async generateGraph() {
        return {};
      },
      async verifyGraph() {
        return { ok: true };
      },
      async generateCode() {
        return 'x';
      },
      async executeCode() {
        return { ok: true };
      },
    },
    { runId: 'r1' },
  );
  assert.equal(out.runId, 'r1');
  assert.equal(out.ok, true);
  assert.ok(orch.getRun('r1'));
  assert.deepEqual(orch.listRuns(), ['r1']);
  assert.throws(() => createOrchestrator({ limits: { maxGraphAttempts: 0 } }), RangeError);
});

test('apply registers service and prompt section', () => {
  const provided = new Map();
  const sections = [];
  const ctx = {
    provide(key, value) {
      provided.set(key, value);
    },
    systemPrompt: {
      section(s) {
        sections.push(s);
      },
    },
  };
  const orch = apply(ctx, { limits: { maxGraphAttempts: 2, maxCodeAttempts: 2 } });
  assert.ok(provided.has('epiAgentOrchestrator'));
  assert.equal(provided.get('epiAgentOrchestrator'), orch);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'epi-agent-orchestrator/plan');
  assert.equal(typeof sections[0].text, 'string');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx is required');

  // The host has already loaded the Plugin for this Profile: use that live instance.
  // Calling apply() here would provide the service a second time and the host rejects it.
  const orchestrator = ctx.reflect.get('epiAgentOrchestrator');
  assert.ok(orchestrator, 'the installed Plugin must provide service "epiAgentOrchestrator"');
  assert.equal(typeof orchestrator.run, 'function', 'service must expose run(deps, options)');
  assert.equal(typeof orchestrator.getRun, 'function', 'service must expose getRun(runId)');
  assert.equal(typeof orchestrator.listRuns, 'function', 'service must expose listRuns()');
  assert.ok(Number.isInteger(orchestrator.limits.maxGraphAttempts) && orchestrator.limits.maxGraphAttempts >= 1, 'service must expose a positive maxGraphAttempts budget');
  assert.ok(Number.isInteger(orchestrator.limits.maxCodeAttempts) && orchestrator.limits.maxCodeAttempts >= 1, 'service must expose a positive maxCodeAttempts budget');
  assert.ok(Number.isInteger(orchestrator.limits.maxFeedbackChars) && orchestrator.limits.maxFeedbackChars >= 1, 'service must expose a positive maxFeedbackChars budget');

  // The plan section must reach a real assembly of this Profile, exactly once.
  const assembled = await ctx.systemPrompt.assemble({});
  const planSections = assembled.sections.filter(section => section.name === 'epi-agent-orchestrator/plan');
  assert.equal(planSections.length, 1, 'prompt section epi-agent-orchestrator/plan must be assembled exactly once');
  assert.ok(
    String(planSections[0].text).includes('Two-stage bounded orchestration is available as service'),
    'prompt section must announce the exposed service',
  );

  const graphPrompts = [];
  const codePrompts = [];
  const result = await orchestrator.run(
    {
      async generateGraph({ attempt, prompt }) {
        graphPrompts.push(prompt);
        return { attempt };
      },
      async verifyGraph({ attempt }) {
        return attempt === 1 ? { ok: false, issues: ['missing waning transition'] } : { ok: true };
      },
      async generateCode({ attempt, prompt }) {
        codePrompts.push(prompt);
        return `sim-${attempt}`;
      },
      async executeCode({ attempt }) {
        if (attempt === 1) return { ok: false, error: new Error('NaN in compartment state') };
        return { ok: true, result: { loss: 0.02 } };
      },
      async calibrateAndValidate() {
        return { ok: true };
      },
    },
    { runId: 'runtime-check', graphPrompt: 'GRAPH', codePrompt: 'CODE' },
  );

  assert.equal(result.ok, true, 'pipeline must succeed on second attempt of each stage');
  assert.equal(result.stopReason, 'validated');
  assert.equal(result.graphStage.attempts.length, 2);
  assert.equal(result.codeStage.attempts.length, 2);
  assert.ok(graphPrompts[1].includes('missing waning transition'), 'graph feedback must reach next prompt');
  assert.ok(codePrompts[1].includes('NaN in compartment state'), 'code error trace must reach next prompt');
  assert.deepEqual(result.codeStage.result, { loss: 0.02 });

  const stored = orchestrator.getRun('runtime-check');
  assert.ok(stored, 'run must be recorded');
  assert.equal(stored.result.ok, true);

  const exhausted = await orchestrator.run(
    {
      async generateGraph() {
        return {};
      },
      async verifyGraph() {
        return { ok: false, issues: ['always invalid'] };
      },
      async generateCode() {
        throw new Error('must not be called');
      },
      async executeCode() {
        throw new Error('must not be called');
      },
    },
    { runId: 'runtime-check-exhausted' },
  );
  assert.equal(exhausted.ok, false, 'exhausted graph budget must fail');
  assert.equal(exhausted.stopReason, 'graph-budget-exhausted');
  assert.equal(exhausted.codeStage, null);

  await assert.rejects(
    () => orchestrator.run({}, { runId: 'runtime-check-invalid' }),
    TypeError,
    'missing deps must be rejected',
  );
}
