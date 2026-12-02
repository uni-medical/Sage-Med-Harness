// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  __internals,
} from './index.mjs';

const {
  normalizeConfig,
  countWords,
  fastPath,
  tlrForward,
  gumbelSoftmax,
  klDivergence,
  totalVariation,
  routingReward,
  utilityBound,
  buildDispatchPlan,
  route,
  softmax,
  promptTextOf,
  createPreStepHandler,
} = __internals;

const SERVICE = 'amar-net-hybrid-router.router';

function identityParams(dim, actions, blocks) {
  const W1 = [];
  for (let i = 0; i < dim; i += 1) {
    const row = new Array(dim).fill(0);
    row[i] = 1;
    W1.push(row);
  }
  const W2 = [];
  for (let i = 0; i < dim; i += 1) {
    const row = new Array(dim).fill(0);
    row[i] = 1;
    W2.push(row);
  }
  const residual = [];
  for (let l = 0; l < blocks; l += 1) {
    const W3 = [];
    const W4 = [];
    for (let i = 0; i < dim; i += 1) {
      const r3 = new Array(dim).fill(0);
      const r4 = new Array(dim).fill(0);
      r3[i] = 1;
      r4[i] = 1;
      W3.push(r3);
      W4.push(r4);
    }
    residual.push({ W3, W4, b3: new Array(dim).fill(0), b4: new Array(dim).fill(0) });
  }
  const Wout = [];
  for (let a = 0; a < actions; a += 1) {
    const row = new Array(dim).fill(0);
    row[a % dim] = 1;
    Wout.push(row);
  }
  return { W1, b1: new Array(dim).fill(0), W2, b2: new Array(dim).fill(0), residual, Wout, bout: new Array(actions).fill(0) };
}

function userMessage(text) {
  return { id: `m-${text.length}`, role: 'user', content: [{ type: 'text', text }] };
}

const EXPLICIT_PROMPTS = [
  'Analyze this chest X-ray image for pneumonia.',
  'Read the CT scan image and describe the findings.',
  'Describe what you see in this radiology image.',
  '请分析这张胸部X光影像。',
  '请解读这张CT影像并给出影像学所见。',
];
const AMBIGUOUS = 'qwertyuiop zxcvbnm';
const ROUTING_MARKER = /(route|routing|dispatch|fast[- ]?path|tlr|orchestrat|编排|路由|派发|快速路径)/i;

test('exports name and empty inject (extension, not factory replacement)', () => {
  assert.equal(name, 'amar-net-hybrid-router');
  assert.deepEqual(inject, []);
});

test('countWords handles empty, whitespace and normal text', () => {
  assert.equal(countWords(''), 0);
  assert.equal(countWords('   '), 0);
  assert.equal(countWords('a b c'), 3);
  assert.throws(() => countWords(42), TypeError);
});

test('fastPath hits a configured rule and reports confidence', () => {
  const cfg = normalizeConfig({
    fastPathRules: [{ pattern: '\\bchest x-?ray\\b', action: 'image', confidence: 0.9 }],
  });
  const r = fastPath('Please analyze this chest X-ray image', cfg);
  assert.equal(r.hit, true);
  assert.equal(r.action, 'image');
  assert.equal(r.confidence, 0.9);
});

test('fastPath rejects over-long prompts and empty input', () => {
  const cfg = normalizeConfig({
    fastPathMaxWords: 3,
    fastPathRules: [{ pattern: 'image', action: 'image', confidence: 1 }],
  });
  assert.equal(fastPath('one two three four image', cfg).hit, false);
  assert.equal(fastPath('one two three four image', cfg).reason, 'word-limit-exceeded');
  assert.equal(fastPath('', cfg).reason, 'empty-input');
});

test('fastPath ignores rules below confidence threshold', () => {
  const cfg = normalizeConfig({
    fastPathMinConfidence: 0.8,
    fastPathRules: [{ pattern: 'image', action: 'image', confidence: 0.5 }],
  });
  assert.equal(fastPath('image', cfg).hit, false);
});

test('packaged default config makes Stage 1 reachable for explicit modalities', () => {
  const cfg = normalizeConfig();
  assert.ok(cfg.fastPathRules.length > 0, 'default fastPathRules must not be empty');
  for (const prompt of EXPLICIT_PROMPTS) {
    const r = fastPath(prompt, cfg);
    assert.equal(r.hit, true, `default rules must hit explicit prompt: ${prompt}`);
    assert.equal(r.action, 'image');
    assert.ok(r.confidence >= cfg.fastPathMinConfidence);
    assert.ok(r.words <= cfg.fastPathMaxWords);
  }
  const ambiguous = fastPath(AMBIGUOUS, cfg);
  assert.equal(ambiguous.hit, false);
  assert.equal(ambiguous.reason, 'no-rule-matched');
});

test('packaged default config keeps the word cap active', () => {
  const cfg = normalizeConfig();
  const longPrompt = `${AMBIGUOUS} ${'word '.repeat(cfg.fastPathMaxWords)} xray`;
  const r = fastPath(longPrompt, cfg);
  assert.equal(countWords(longPrompt), cfg.fastPathMaxWords + 3);
  assert.equal(r.hit, false);
  assert.equal(r.reason, 'word-limit-exceeded');
});

test('normalizeConfig rejects invalid values', () => {
  assert.throws(() => normalizeConfig({ bottleneckDim: 0 }), TypeError);
  assert.throws(() => normalizeConfig({ temperature: 0 }), RangeError);
  assert.throws(() => normalizeConfig({ actions: [] }), TypeError);
  assert.throws(() => normalizeConfig({ fastPathRules: [{ pattern: 'x', action: 'nope' }] }), TypeError);
  assert.throws(() => normalizeConfig({ fastPathRules: [{ pattern: 'x', action: 'image', confidence: 2 }] }), RangeError);
  assert.throws(() => normalizeConfig({ fastPathRules: [{ pattern: '(', action: 'image' }] }), TypeError);
});

test('softmax sums to one and is order preserving', () => {
  const p = softmax([1, 2, 3]);
  const sum = p.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-12);
  assert.ok(p[2] > p[1] && p[1] > p[0]);
  assert.throws(() => softmax([]), TypeError);
});

test('tlrForward produces a valid distribution over actions', () => {
  const cfg = normalizeConfig({ bottleneckDim: 4, residualBlocks: 2, actions: ['a', 'b', 'c'], fastPathRules: [] });
  const params = identityParams(4, 3, 2);
  const out = tlrForward([0.1, -0.2, 0.3, 0.4], params, cfg);
  assert.equal(out.probs.length, 3);
  const sum = out.probs.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
  assert.equal(out.state.length, 4);
});

test('tlrForward is deterministic for identical inputs', () => {
  const cfg = normalizeConfig({ bottleneckDim: 3, residualBlocks: 1, actions: ['a', 'b'], fastPathRules: [] });
  const params = identityParams(3, 2, 1);
  const a = tlrForward([0.5, 0.5, 0.5], params, cfg);
  const b = tlrForward([0.5, 0.5, 0.5], params, cfg);
  assert.deepEqual(a.probs, b.probs);
});

test('tlrForward rejects malformed params and inputs', () => {
  const cfg = normalizeConfig({ bottleneckDim: 2, residualBlocks: 1, actions: ['a'], fastPathRules: [] });
  assert.throws(() => tlrForward([], identityParams(2, 1, 1), cfg), TypeError);
  assert.throws(() => tlrForward([1, 2], { W1: [], W2: [], Wout: [] }, cfg), TypeError);
  // two-action head against a single-action space must be rejected
  assert.throws(() => tlrForward([1, 2], identityParams(2, 2, 1), cfg), RangeError);
});

test('gumbelSoftmax returns a distribution and validates temperature', () => {
  const seq = [0.1, 0.5, 0.9];
  let i = 0;
  const rng = () => seq[i++ % seq.length];
  const p = gumbelSoftmax([0.1, 0.2, 0.3], 0.5, rng);
  const sum = p.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
  assert.throws(() => gumbelSoftmax([1], 0), RangeError);
  assert.throws(() => gumbelSoftmax([], 1), TypeError);
});

test('klDivergence is zero for identical distributions and positive otherwise', () => {
  assert.equal(klDivergence([0.5, 0.5], [0.5, 0.5]), 0);
  assert.ok(klDivergence([0.9, 0.1], [0.5, 0.5]) > 0);
  // teacher mass on the second class only: D_KL = ln 2
  assert.ok(Math.abs(klDivergence([0, 1], [0.5, 0.5]) - Math.LN2) < 1e-12);
  assert.equal(klDivergence([0.5, 0.5], [0, 1]), Infinity);
  // distillation convention: a collapsed student (zero support) is an unbounded
  // penalty even where the teacher carries no mass on that class
  assert.equal(klDivergence([1, 0], [0.5, 0]), Infinity);
  assert.throws(() => klDivergence([0.5], [0.5, 0.5]), RangeError);
});

test('totalVariation matches hand-computed value', () => {
  assert.equal(totalVariation([1, 0], [0, 1]), 1);
  assert.equal(totalVariation([0.5, 0.5], [0.5, 0.5]), 0);
  assert.equal(totalVariation([0.75, 0.25], [0.25, 0.75]), 0.5);
  assert.throws(() => totalVariation([1], [1, 0]), RangeError);
});

test('routingReward follows alpha*U - lambda*C', () => {
  const cfg = normalizeConfig({ alpha: 2, lambda: 0.5 });
  assert.equal(routingReward(1, 2, cfg), 1);
  assert.equal(routingReward(0, 0, cfg), 0);
  assert.throws(() => routingReward(NaN, 1, cfg), TypeError);
});

test('utilityBound is tv * maxDelta and validates range', () => {
  assert.equal(utilityBound(0.5, 4), 2);
  assert.equal(utilityBound(0, 10), 0);
  assert.throws(() => utilityBound(1.5, 1), RangeError);
  assert.throws(() => utilityBound(0.5, -1), RangeError);
});

test('buildDispatchPlan is acyclic, unidirectional and deduplicated', () => {
  const cfg = normalizeConfig({ actions: ['image', 'statistics', 'report'], fastPathRules: [] });
  const plan = buildDispatchPlan(['image', 'image', 'report'], cfg);
  assert.equal(plan.topology, 'hierarchical-feed-forward');
  assert.equal(plan.acyclic, true);
  assert.equal(plan.negotiation, false);
  assert.equal(plan.stages.length, 2);
  assert.equal(plan.maxSteps, 2);
  assert.ok(plan.stages.every((s) => s.from === 'orchestrator' && s.mode === 'unidirectional'));
  assert.deepEqual(plan.stages.map((s) => s.to), ['image', 'report']);
  assert.throws(() => buildDispatchPlan(['unknown'], cfg), RangeError);
});

test('route prefers fast path over TLR', () => {
  const cfg = normalizeConfig({
    bottleneckDim: 2,
    residualBlocks: 1,
    actions: ['image', 'general'],
    fastPathRules: [{ pattern: 'x-?ray', action: 'image', confidence: 1 }],
  });
  const params = identityParams(2, 2, 1);
  const r = route('show the xray', [1, 0], params, cfg);
  assert.equal(r.path, 'fast');
  assert.equal(r.action, 'image');
  assert.equal(r.plan.maxSteps, 1);
  assert.equal(r.plan.stages.length, 1);
  assert.deepEqual(r.probs, [1, 0]);
});

test('route falls back to TLR and reports missing embedding', () => {
  const cfg = normalizeConfig({ bottleneckDim: 2, residualBlocks: 1, actions: ['image', 'general'], fastPathRules: [] });
  const params = identityParams(2, 2, 1);
  const r = route('ambiguous prompt', [1, 0], params, cfg);
  assert.equal(r.path, 'tlr');
  assert.ok(cfg.actions.includes(r.action));
  const missing = route('ambiguous prompt', undefined, params, cfg);
  assert.equal(missing.path, 'fallback');
  assert.equal(missing.action, null);
  assert.equal(missing.reason, 'no-embedding-provided');
});

test('routingNote states the action and plan only for a fast-path dispatch', () => {
  const svc = apply({ provide() {} }, {});
  for (const prompt of EXPLICIT_PROMPTS) {
    const note = svc.routingNote(prompt);
    assert.equal(typeof note, 'string', `explicit prompt must route: ${prompt}`);
    assert.match(note, ROUTING_MARKER);
    assert.match(note, /(^|[^\w])image([^\w]|$)/);
    assert.match(note, /maxSteps=1/);
  }
  // ambiguous prompts must not fabricate an action
  assert.equal(svc.routingNote(AMBIGUOUS), null);
  assert.equal(svc.routingNote(''), null);
  assert.equal(svc.routingNote('word '.repeat(60)), null);
});

test('pre-step handler injects one model-visible decision message for a routed turn', async () => {
  const svc = apply({ provide() {} }, {});
  const handler = createPreStepHandler(svc, { makeId: () => 'fixed-id' });
  const next = async () => ({ kind: 'enter', messages: [userMessage(EXPLICIT_PROMPTS[0])] });
  const decision = await handler(
    { agent: {}, messages: [userMessage(EXPLICIT_PROMPTS[0])], turn: 1, step: 1, signal: { aborted: false } },
    next,
  );
  assert.equal(decision.kind, 'enter');
  assert.equal(decision.messages.length, 2);
  const injected = decision.messages[1];
  assert.equal(injected.role, 'user');
  assert.equal(injected.source.kind, 'amar-net-hybrid-router');
  const text = injected.content[0].text;
  assert.match(text, ROUTING_MARKER);
  assert.match(text, /(^|[^\w])image([^\w]|$)/);

  // ambiguous prompt -> untouched decision
  const ambiguous = await handler(
    { agent: {}, messages: [userMessage(AMBIGUOUS)], turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages: [userMessage(AMBIGUOUS)] }),
  );
  assert.deepEqual(ambiguous.messages, [userMessage(AMBIGUOUS)]);

  // later steps and aborted turns are left alone
  const step2 = await handler({ messages: [userMessage(EXPLICIT_PROMPTS[0])], step: 2 }, next);
  assert.equal(step2.messages.length, 1);
  const aborted = await handler(
    { messages: [userMessage(EXPLICIT_PROMPTS[0])], step: 1, signal: { aborted: true } },
    next,
  );
  assert.equal(aborted.messages.length, 1);
  // router-injected messages never re-route themselves
  assert.equal(promptTextOf([injected]), '');
});

test('apply provides the service and registers the pre-step listener', () => {
  const provided = {};
  const listeners = [];
  const ctx = {
    provide: (key, value) => { provided[key] = value; },
    on: (event, handler) => { listeners.push([event, handler]); return () => {}; },
  };
  const svc = apply(ctx, { actions: ['a', 'b'], fastPathRules: [] });
  assert.equal(provided[SERVICE], svc);
  assert.equal(svc.name, 'amar-net-hybrid-router');
  assert.equal(typeof svc.route, 'function');
  assert.equal(listeners.length, 1);
  assert.equal(listeners[0][0], 'agent/pre-step');
  assert.equal(typeof listeners[0][1], 'function');
});

export async function runtimeCheck(ctx, assertFn) {
  const a = assertFn || assert;
  a.ok(ctx, 'runtime ctx required');
  const reflect = ctx.reflect;
  a.ok(reflect && typeof reflect.get === 'function', 'runtimeCheck needs the real host ctx exposing ctx.reflect.get');
  const svc = reflect.get(SERVICE);
  a.ok(svc, `live host must provide ${SERVICE}`);

  // R1: service surface + default configuration of the installed copy
  for (const method of [
    'route',
    'fastPath',
    'tlrForward',
    'gumbelSoftmax',
    'klDivergence',
    'totalVariation',
    'routingReward',
    'utilityBound',
    'buildDispatchPlan',
    'routingNote',
  ]) {
    a.equal(typeof svc[method], 'function', `${method} must be a service method`);
  }
  a.equal(svc.name, 'amar-net-hybrid-router');
  const cfg = svc.config;
  a.ok(Array.isArray(cfg.actions) && cfg.actions.length >= 2, 'actions must have >= 2 entries');
  a.ok(Number.isInteger(cfg.bottleneckDim) && cfg.bottleneckDim > 0, 'bottleneckDim must be a positive integer');
  a.ok(Number.isInteger(cfg.residualBlocks) && cfg.residualBlocks > 0, 'residualBlocks must be a positive integer');
  a.ok(cfg.alpha > 0, 'alpha must be > 0');
  a.ok(cfg.lambda >= 0, 'lambda must be >= 0');
  a.ok(Array.isArray(cfg.fastPathRules) && cfg.fastPathRules.length > 0, 'installed copy needs a reachable fast path');

  // R2: empty and over-long input never dispatch
  const empty = svc.fastPath('');
  a.equal(empty.hit, false);
  a.match(empty.reason, /empty/);
  const longPrompt = `${AMBIGUOUS} ${'word '.repeat(cfg.fastPathMaxWords)} xray`;
  const over = svc.fastPath(longPrompt);
  a.equal(over.hit, false);
  a.match(over.reason, /word/);

  // R3: explicit modality request takes the Stage-1 fast path with a 1-step plan
  const explicit = 'Analyze this chest X-ray image for pneumonia.';
  const fast = svc.fastPath(explicit);
  a.equal(fast.hit, true);
  a.ok(cfg.actions.includes(fast.action));
  a.ok(fast.confidence >= cfg.fastPathMinConfidence);
  const routed = svc.route(explicit);
  a.equal(routed.path, 'fast');
  a.equal(routed.action, fast.action);
  a.equal(routed.plan.stages.length, 1);
  a.equal(routed.plan.maxSteps, 1);

  // R4: ambiguous input produces no decision the model could follow
  const ambiguousRoute = svc.route(AMBIGUOUS, undefined);
  a.equal(ambiguousRoute.path, 'fallback');
  a.equal(ambiguousRoute.action, null);
  a.equal(svc.routingNote(AMBIGUOUS), null);

  // R5: the decision is rendered into model-visible text carrying action + plan
  for (const prompt of EXPLICIT_PROMPTS) {
    const note = svc.routingNote(prompt);
    a.ok(typeof note === 'string' && note.length > 0, `explicit prompt must produce a decision: ${prompt}`);
    a.match(note, ROUTING_MARKER);
    a.match(note, /(^|[^\w])image([^\w]|$)/);
  }

  // R6: the live service drives the step, without a fake ctx
  const handler = createPreStepHandler(svc, { makeId: () => 'runtime-check-id' });
  const injectedDecision = await handler(
    { messages: [userMessage(explicit)], turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages: [userMessage(explicit)] }),
  );
  a.equal(injectedDecision.messages.length, 2);
  a.equal(injectedDecision.messages[1].source.kind, 'amar-net-hybrid-router');
  const injectedText = injectedDecision.messages[1].content[0].text;
  a.match(injectedText, ROUTING_MARKER);
  a.match(injectedText, /(^|[^\w])image([^\w]|$)/);
  const controlDecision = await handler(
    { messages: [userMessage(AMBIGUOUS)], turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'enter', messages: [userMessage(AMBIGUOUS)] }),
  );
  a.equal(controlDecision.messages.length, 1);

  // R7: Stage-2 TLR forward pass stays deterministic and bounded by the action space
  const params = identityParams(cfg.bottleneckDim, cfg.actions.length, cfg.residualBlocks);
  const zero = new Array(cfg.bottleneckDim).fill(0);
  const uniform = svc.tlrForward(zero, params);
  a.equal(uniform.probs.length, cfg.actions.length);
  const sum = uniform.probs.reduce((x, y) => x + y, 0);
  a.ok(Math.abs(sum - 1) < 1e-9, 'TLR probabilities must sum to 1');
  for (const p of uniform.probs) a.ok(Math.abs(p - 1 / cfg.actions.length) < 1e-9, 'zero input must be uniform');
  const peakedInput = new Array(cfg.bottleneckDim).fill(0);
  peakedInput[0] = 12;
  const peaked = svc.tlrForward(peakedInput, params);
  let bestIdx = 0;
  for (let i = 1; i < peaked.probs.length; i += 1) if (peaked.probs[i] > peaked.probs[bestIdx]) bestIdx = i;
  a.equal(bestIdx, 0);
  a.ok(peaked.probs[0] > 0.55, 'peaked input must concentrate mass');
  a.ok(peaked.probs[0] - peaked.probs[1] > 0.1, 'peaked input must separate from the runner-up');
  const peekedRoute = svc.route(AMBIGUOUS, peakedInput, params);
  a.equal(peekedRoute.path, 'tlr');
  a.equal(peekedRoute.action, cfg.actions[0]);
  a.equal(peekedRoute.plan.stages[0].to, peekedRoute.action);

  // R8: dispatch plan is hierarchical, acyclic, negotiation-free and step-bounded
  a.ok(cfg.actions.length >= 3);
  const plan = svc.buildDispatchPlan([cfg.actions[0], cfg.actions[0], cfg.actions[1]]);
  a.equal(plan.topology, 'hierarchical-feed-forward');
  a.equal(plan.acyclic, true);
  a.equal(plan.negotiation, false);
  a.equal(plan.stages.length, 2);
  a.equal(plan.maxSteps, 2);
  a.deepEqual(plan.stages.map((s) => s.to), [cfg.actions[0], cfg.actions[1]]);
  for (const stage of plan.stages) {
    a.equal(stage.from, 'orchestrator');
    a.equal(stage.mode, 'unidirectional');
  }
  a.throws(() => svc.buildDispatchPlan(['not-an-action']), RangeError);

  // R9: gumbel-softmax annealing, distillation and the reward/utility arithmetic
  const seq = [0.1, 0.5, 0.9, 0.2];
  let k = 0;
  const rng = () => seq[k++ % seq.length];
  const logits = [0.4, 0.1, 0.2];
  const sharp = svc.gumbelSoftmax(logits, 0.1, rng);
  k = 0;
  const flat = svc.gumbelSoftmax(logits, 5, rng);
  const spread = (p) => Math.max(...p) - Math.min(...p);
  a.ok(spread(sharp) > spread(flat), 'low temperature must sharpen the sampling distribution');
  a.throws(() => svc.gumbelSoftmax(logits, 0, rng), RangeError);
  for (const p of [sharp, flat]) a.ok(Math.abs(p.reduce((x, y) => x + y, 0) - 1) < 1e-9);
  a.equal(svc.klDivergence([0.5, 0.5], [0.5, 0.5]), 0);
  a.ok(Math.abs(svc.klDivergence([0, 1], [0.5, 0.5]) - Math.LN2) < 1e-12);
  a.equal(svc.klDivergence([0.5, 0.5], [0, 1]), Infinity);
  a.throws(() => svc.klDivergence([0.5], [0.5, 0.5]), RangeError);
  a.equal(svc.totalVariation([1, 0], [0, 1]), 1);
  a.equal(svc.totalVariation([0.5, 0.5], [0.5, 0.5]), 0);
  a.equal(svc.routingReward(2, 3), cfg.alpha * 2 - cfg.lambda * 3);
  a.ok(svc.routingReward(3, 1) > svc.routingReward(1, 1), 'reward must be monotonic in utility');
  a.equal(svc.utilityBound(0.4, 5), 2);
  a.throws(() => svc.utilityBound(1.5, 1), RangeError);

  return { ok: true, fastAction: routed.action, path: routed.path, actions: cfg.actions.length };
}