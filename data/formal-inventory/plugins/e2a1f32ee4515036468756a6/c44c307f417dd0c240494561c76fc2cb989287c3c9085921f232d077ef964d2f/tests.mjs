// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  normalizeReactionKey,
  normalizeScore,
  constrainedValue,
  buildEvaluationContext,
  createTaskMemory,
  renderMemorySection,
  apply,
  name,
  inject,
} from './index.mjs';

const SECTION = 'larc-evaluator-context-memory';
const SERVICE = 'larcEvaluatorMemory';

/**
 * Minimal stand-in for the host prompt registry used only by unit tests.
 * It enforces the real registration contract, including the finite `order`
 * requirement that previously aborted plugin activation.
 */
function createStrictPromptHost() {
  const sections = new Map();
  const contexts = new Map();
  const provided = new Map();
  const ctx = {
    systemPrompt: {
      section: (entry) => {
        if (!Number.isFinite(entry.order)) throw new TypeError(`prompt section "${entry.name}" order must be a finite number`);
        if (sections.has(entry.name)) throw new Error(`prompt section "${entry.name}" is already registered`);
        sections.set(entry.name, entry);
      },
      context: (entry) => {
        if (!Number.isFinite(entry.order)) throw new TypeError(`prompt context "${entry.name}" order must be a finite number`);
        if (contexts.has(entry.name)) throw new Error(`prompt context "${entry.name}" is already registered`);
        contexts.set(entry.name, entry);
      },
    },
    provide: (serviceName, service) => {
      provided.set(serviceName, service);
    },
  };
  return { ctx, sections, contexts, provided };
}

test('plugin metadata', () => {
  assert.equal(name, 'larc-evaluator-context-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeReactionKey sorts reactants and trims', () => {
  assert.equal(normalizeReactionKey('B.O>>P'), 'B.O>>P');
  assert.equal(normalizeReactionKey('O.B>>P'), 'B.O>>P');
  assert.equal(normalizeReactionKey({ reactants: ['B', 'A'], product: 'P' }), 'A.B>>P');
  assert.equal(normalizeReactionKey(' A . B >> P '), 'A.B>>P');
});

test('normalizeReactionKey rejects malformed input', () => {
  assert.throws(() => normalizeReactionKey('no-separator'), TypeError);
  assert.throws(() => normalizeReactionKey('A>>B>>C'), TypeError);
  assert.throws(() => normalizeReactionKey('>>P'), TypeError);
  assert.throws(() => normalizeReactionKey('A>>'), TypeError);
  assert.throws(() => normalizeReactionKey(42), TypeError);
  assert.throws(() => normalizeReactionKey({ reactants: 'A' }), TypeError);
});

test('normalizeScore clamps and rounds', () => {
  assert.equal(normalizeScore(1), 1);
  assert.equal(normalizeScore(5), 5);
  assert.equal(normalizeScore(0), 1);
  assert.equal(normalizeScore(9), 5);
  assert.equal(normalizeScore(3.4), 3);
  assert.equal(normalizeScore(3.6), 4);
  assert.throws(() => normalizeScore('3'), TypeError);
  assert.throws(() => normalizeScore(NaN), TypeError);
  assert.throws(() => normalizeScore(Infinity), TypeError);
});

test('constrainedValue applies Equation 1 with default for missing', () => {
  const lookup = (key) => (key === 'A>>P' ? 2 : undefined);
  const v = constrainedValue(10, ['A>>P', 'B>>P'], lookup, 2, 5);
  assert.equal(v, 10 + 2 * (2 + 5));
});

test('constrainedValue rejects bad arguments', () => {
  assert.throws(() => constrainedValue('x', [], () => 1), TypeError);
  assert.throws(() => constrainedValue(1, 'not-array', () => 1), TypeError);
  assert.throws(() => constrainedValue(1, [], 'not-fn'), TypeError);
  assert.throws(() => constrainedValue(1, [], () => 1, 0), TypeError);
});

test('buildEvaluationContext renders calls and outputs', () => {
  const text = buildEvaluationContext(
    [{ tool: 'Carcinogenicity', args: ['CCO', 'CCN'] }],
    [{ tool: 'Carcinogenicity', result: '0.1, 0.2' }],
  );
  assert.match(text, /Carcinogenicity\(CCO, CCN\)/);
  assert.match(text, /Carcinogenicity -> 0.1, 0.2/);
});

test('buildEvaluationContext handles empty arrays', () => {
  const text = buildEvaluationContext([], []);
  assert.match(text, /\(none\)/);
});

test('buildEvaluationContext rejects malformed entries', () => {
  assert.throws(() => buildEvaluationContext('x', []), TypeError);
  assert.throws(() => buildEvaluationContext([{}], []), TypeError);
  assert.throws(() => buildEvaluationContext([], [{}]), TypeError);
});

test('task memory caches scores and counts hits/misses', () => {
  const m = createTaskMemory({ maxEvaluations: 2, defaultScore: 5 });
  assert.equal(m.getScore('A>>P'), 5);
  assert.equal(m.recordScore('A>>P', 3).stored, true);
  assert.equal(m.getScore('A>>P'), 3);
  assert.equal(m.hasScore('A>>P'), true);
  assert.equal(m.hasScore('B>>P'), false);
  const snap = m.snapshot();
  assert.equal(snap.stats.hits, 1);
  assert.equal(snap.stats.misses, 1);
  assert.equal(snap.size, 1);
});

test('task memory enforces evaluation budget', () => {
  const m = createTaskMemory({ maxEvaluations: 1 });
  assert.equal(m.recordScore('A>>P', 4).stored, true);
  const second = m.recordScore('B>>P', 2);
  assert.equal(second.stored, false);
  assert.equal(second.reason, 'evaluation-budget-exhausted');
  assert.equal(m.getScore('B>>P'), 5);
  assert.equal(m.snapshot().stats.budgetExhausted >= 1, true);
});

test('task memory freezes evaluation instructions', () => {
  const m = createTaskMemory();
  assert.equal(m.getEvaluationInstructions(), null);
  assert.equal(m.setEvaluationInstructions('plan v1'), 1);
  assert.equal(m.setEvaluationInstructions('plan v2'), 2);
  assert.equal(m.getEvaluationInstructions(), 'plan v2');
  assert.throws(() => m.setEvaluationInstructions(''), TypeError);
});

test('task memory routeValue uses cached and default scores', () => {
  const m = createTaskMemory({ defaultScore: 5 });
  m.recordScore('A>>P', 1);
  const v = m.routeValue(0, ['A>>P', 'B>>P']);
  assert.equal(v, 2 * (1 + 5));
});

test('renderMemorySection includes instructions and stats', () => {
  const m = createTaskMemory({ maxEvaluations: 10 });
  m.setEvaluationInstructions('Use Carcinogenicity tool.');
  m.recordScore('A>>P', 4);
  const text = renderMemorySection(m);
  assert.match(text, /Use Carcinogenicity tool\./);
  assert.match(text, /Cached reaction scores: 1 \/ 10/);
});

test('apply registers ordered prompt section and context in a host-faithful registry', () => {
  // Regression: the host rejects section()/context() without a finite `order`;
  // an earlier version registered the dynamic context without one, so apply threw
  // and the plugin never activated. This host stand-in enforces that contract.
  const host = createStrictPromptHost();
  const service = apply(host.ctx, { maxEvaluations: 3 });

  assert.equal(host.sections.size, 1);
  assert.equal(host.contexts.size, 1);
  const section = host.sections.get(SECTION);
  const context = host.contexts.get(SECTION);
  assert.ok(section, 'prompt section must be registered under the plugin name');
  assert.ok(context, 'dynamic context must be registered under the plugin name');
  assert.equal(Number.isFinite(section.order), true, 'section order must be a finite number');
  assert.equal(Number.isFinite(context.order), true, 'context order must be a finite number');
  assert.ok(context.order > section.order, 'dynamic context must sort after the memory section');
  // Frozen evaluator instructions are literal text, never prompt templates.
  assert.equal(section.interpolate, false);
  assert.equal(context.interpolate, false);

  assert.equal(typeof section.text, 'function');
  assert.equal(typeof context.text, 'function');
  assert.equal(host.provided.get(SERVICE), service);

  service.setEvaluationInstructions('frozen plan');
  assert.match(section.text(), /frozen plan/);
  assert.match(context.text(), /frozen plan/);
  assert.match(section.text(), /version 1/);
});

test('apply keeps frozen instructions literal when they contain brace groups', () => {
  const host = createStrictPromptHost();
  const service = apply(host.ctx);
  service.setEvaluationInstructions('Use {{tool}} only when the rubric allows it.');
  // interpolate:false means the host renders this verbatim instead of expanding
  // an unknown prompt variable (which would throw during assembly).
  assert.equal(host.sections.get(SECTION).interpolate, false);
  assert.match(host.contexts.get(SECTION).text(), /\{\{tool\}\}/);
});

/**
 * Behavior check against the real installed host. It must use the service the
 * plugin already published (never call apply again) and the real prompt registry.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'ctx must be provided');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get must be available');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'ctx.systemPrompt.assemble must exist');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `the installed plugin must publish ${SERVICE}`);
  for (const method of ['setEvaluationInstructions', 'getEvaluationInstructions', 'recordScore', 'getScore', 'hasScore', 'routeValue', 'snapshot', 'buildEvaluationContext']) {
    assert.equal(typeof service[method], 'function', `service must implement ${method}()`);
  }

  const initial = service.snapshot();
  assert.ok(typeof initial.taskId === 'string' && initial.taskId.length > 0, 'task memory must carry a task id');
  assert.equal(initial.defaultScore, 5, 'unevaluated reactions default to 5');
  assert.equal(initial.lambda, 2, 'constraint weight defaults to 2');

  const assembled0 = await ctx.systemPrompt.assemble({});
  const sections0 = (assembled0.sections ?? []).filter((s) => s.name === SECTION);
  const contexts0 = (assembled0.contexts ?? []).filter((c) => c.name === SECTION);
  assert.equal(sections0.length, 1, 'real prompt assembly must contain exactly one memory section');
  assert.equal(contexts0.length, 1, 'real prompt assembly must contain exactly one memory context');
  const cacheLine = `Cached reaction scores: ${initial.size} / ${initial.maxEvaluations}`;
  assert.ok(sections0[0].text.includes(cacheLine), 'section must expose the real cache size');

  // (1) frozen evaluation instructions + version, visible in the real prompt.
  const plan = `RUNTIME-CHECK-PLAN-${randomUUID().slice(0, 8)}: use Carcinogenicity(SMILES); 5=constraint satisfied.`;
  const version = service.setEvaluationInstructions(plan);
  assert.equal(version, initial.instructionsVersion + 1, 'writing instructions must advance the frozen version');
  assert.equal(service.getEvaluationInstructions(), plan);

  // (2) normalized reaction cache with optimistic default fallback.
  const held = service.recordScore('OCC.CC(=O)O>>CC(=O)OCC', 2);
  assert.equal(held.stored, true, 'first score inside the budget must be stored');
  assert.equal(service.hasScore('CC(=O)O.OCC>>CC(=O)OCC'), true, 'reactant order must not change the cache key');
  assert.equal(service.getScore('CC(=O)O.OCC>>CC(=O)OCC'), 2, 'cache hit must reuse the recorded score');
  assert.equal(service.getScore('CCN>>CC=O'), 5, 'cache miss must fall back to the optimistic default');

  const assembled1 = await ctx.systemPrompt.assemble({});
  const sectionText = (assembled1.sections ?? []).filter((s) => s.name === SECTION)[0].text;
  const contextText = (assembled1.contexts ?? []).filter((c) => c.name === SECTION)[0].text;
  assert.notEqual(sectionText, sections0[0].text, 'assembly must change after the memory changed');
  assert.ok(sectionText.includes(plan), 'frozen instructions must reach the real system prompt');
  assert.ok(sectionText.includes(`version ${version}`), 'prompt must carry the current instructions version');
  assert.ok(contextText.includes(plan), 'frozen instructions must reach the real runtime context');
  assert.ok(sectionText.includes(`Cached reaction scores: ${initial.size + 1} / ${initial.maxEvaluations}`), 'prompt must reflect the stored entry');

  // Equation 1: cached score + default score weighted by lambda.
  assert.equal(
    service.routeValue(0, ['CC(=O)O.OCC>>CC(=O)OCC', 'CCN>>CC=O']),
    2 * (2 + 5),
    'routeValue must combine cached and default scores with lambda=2',
  );

  // (3) two-stage evaluation context is assembled from tool calls and outputs.
  const stage2 = service.buildEvaluationContext(
    [{ tool: 'Carcinogenicity', args: ['CCO', 'CCN'] }],
    [{ tool: 'Carcinogenicity', result: '0.91, 0.02' }],
  );
  assert.ok(stage2.includes('Carcinogenicity(CCO, CCN)'));
  assert.ok(stage2.includes('Carcinogenicity -> 0.91, 0.02'));
  assert.ok(stage2.includes('Tool calls:') && stage2.includes('Tool outputs:'));

  // Rejection paths must leave the frozen state untouched.
  assert.throws(() => service.setEvaluationInstructions('   '), TypeError, 'blank instructions must be rejected');
  assert.equal(service.getEvaluationInstructions(), plan, 'rejected instructions must not change the frozen plan');
  assert.throws(() => service.recordScore('no-separator', 3), TypeError, 'reaction without >> must be rejected');
  assert.throws(() => service.buildEvaluationContext([{}], []), TypeError, 'tool call without a tool name must be rejected');
}