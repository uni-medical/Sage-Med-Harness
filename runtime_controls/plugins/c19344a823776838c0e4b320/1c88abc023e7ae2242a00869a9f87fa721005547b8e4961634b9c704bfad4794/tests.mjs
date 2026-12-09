// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apply,
  name,
  inject,
  __test__,
} from './index.mjs';

const {
  pToE,
  aggregateEValues,
  scoreProposal,
  criticCheck,
  gateProposal,
  createSequentialState,
  stepSequential,
  assertConfig,
  DEFAULT_CONFIG,
  TOOL_NAME,
  evaluationToolParameters,
  createEvaluationTool,
  createEvaluator,
} = __test__;

const strong = (key) => ({
  key,
  nullImpliedByMainNull: true,
  dataAvailable: true,
  implication: 1,
  mechanism: 1,
  predictive: 1,
  feasibility: 1,
});

const weak = (key) => ({
  key,
  nullImpliedByMainNull: true,
  dataAvailable: true,
  implication: 0.1,
  mechanism: 0.1,
  predictive: 0.1,
  feasibility: 0.1,
});

test('exports name, inject and the model-visible tool wiring', () => {
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('tools'), 'the evaluation tool needs the tools service');
  assert.equal(typeof apply, 'function');
});

test('pToE matches hand-computed values', () => {
  // kappa=0.5, p=0.25 -> 0.5 * 0.25^(-0.5) = 0.5 * 2 = 1
  assert.equal(pToE(0.25, 0.5), 1);
  // kappa=0.5, p=1 -> 0.5 * 1 = 0.5
  assert.equal(pToE(1, 0.5), 0.5);
  // kappa=0.5, p=0.01 -> 0.5 * 0.01^(-0.5) = 0.5 * 10 = 5
  assert.equal(pToE(0.01, 0.5), 5);
});

test('pToE rejects invalid input', () => {
  assert.throws(() => pToE(-0.1, 0.5));
  assert.throws(() => pToE(1.5, 0.5));
  assert.throws(() => pToE(NaN, 0.5));
  assert.throws(() => pToE(0.5, 0));
  assert.throws(() => pToE(0.5, 1));
});

test('aggregateEValues multiplies and compares to 1/alpha', () => {
  const r = aggregateEValues([2, 3], 0.1);
  assert.equal(r.eValue, 6);
  assert.equal(r.threshold, 10);
  assert.equal(r.rejected, false);
  const r2 = aggregateEValues([2, 3, 2], 0.1);
  assert.equal(r2.eValue, 12);
  assert.equal(r2.rejected, true);
});

test('aggregateEValues rejects invalid input', () => {
  assert.throws(() => aggregateEValues('x', 0.1));
  assert.throws(() => aggregateEValues([-1], 0.1));
  assert.throws(() => aggregateEValues([1], 0));
});

test('scoreProposal is deterministic, bounded and monotone', () => {
  const p = { implication: 1, mechanism: 1, predictive: 1, feasibility: 1 };
  assert.equal(scoreProposal(p), 1);
  const q = { implication: 0, mechanism: 0, predictive: 0, feasibility: 0 };
  assert.equal(scoreProposal(q), 0);
  const mid = { implication: 0.5, mechanism: 0.5, predictive: 0.5, feasibility: 0.5 };
  assert.equal(scoreProposal(mid), 0.5);
  const bumped = { ...mid, feasibility: 0.6 };
  assert.ok(scoreProposal(bumped) > scoreProposal(mid));
});

test('scoreProposal rejects out-of-range fields', () => {
  assert.throws(() => scoreProposal({ implication: 2, mechanism: 0, predictive: 0, feasibility: 0 }));
  assert.throws(() => scoreProposal({}));
  assert.throws(() => scoreProposal(null));
});

test('criticCheck flags missing null implication and data', () => {
  const bad = { key: 'a', nullImpliedByMainNull: false, dataAvailable: false };
  const r = criticCheck(bad, []);
  assert.equal(r.ok, false);
  assert.equal(r.reasons.length, 2);
  const good = { key: 'a', nullImpliedByMainNull: true, dataAvailable: true };
  assert.equal(criticCheck(good, []).ok, true);
});

test('criticCheck flags redundancy', () => {
  const p = { key: 'a', nullImpliedByMainNull: true, dataAvailable: true };
  const r = criticCheck(p, [{ key: 'a' }]);
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.includes('redundant')));
});

test('gateProposal rejects below the relevance threshold', () => {
  const d = gateProposal(weak('a'), [], { ...DEFAULT_CONFIG, relevanceThreshold: 0.7 });
  assert.equal(d.accepted, false);
  assert.equal(d.stage, 'relevance');
  assert.ok(d.score < 0.7);
});

test('gateProposal accepts a strong proposal', () => {
  const d = gateProposal(strong('a'), [], DEFAULT_CONFIG);
  assert.equal(d.accepted, true);
  assert.equal(d.score, 1);
});

test('sequential state terminates on the rejection threshold', () => {
  let st = createSequentialState({ ...DEFAULT_CONFIG, alpha: 0.1, kappa: 0.5, maxTests: 10 });
  st = stepSequential(st, 0.01); // e=5
  assert.equal(st.rejected, false);
  st = stepSequential(st, 0.01); // e=5, product=25 >= 10
  assert.equal(st.rejected, true);
  assert.equal(st.done, true);
});

test('sequential state terminates on maxTests', () => {
  let st = createSequentialState({ ...DEFAULT_CONFIG, alpha: 0.1, kappa: 0.5, maxTests: 2 });
  st = stepSequential(st, 1); // e=0.5
  st = stepSequential(st, 1); // e=0.5, product=0.25
  assert.equal(st.rejected, false);
  assert.equal(st.done, true);
});

test('assertConfig rejects bad values', () => {
  assert.throws(() => assertConfig({ alpha: 0 }));
  assert.throws(() => assertConfig({ kappa: 1 }));
  assert.throws(() => assertConfig({ relevanceThreshold: 0 }));
  assert.throws(() => assertConfig({ relevanceThreshold: 2 }));
  assert.throws(() => assertConfig({ maxTests: 0 }));
  assert.throws(() => assertConfig({ maxProposals: 0 }));
  assert.throws(() => assertConfig({ maxProposals: 101 }));
});

test('evaluator keeps independent state per session', () => {
  const { service } = createEvaluator(DEFAULT_CONFIG);
  assert.equal(service.recordProposal('s1', strong('a')).accepted, true);
  assert.equal(service.recordProposal('s2', weak('b')).accepted, false);
  assert.equal(service.snapshot('s1').accepted.length, 1);
  assert.equal(service.snapshot('s2').accepted.length, 0);
  assert.equal(service.snapshot('s2').pValues.length, 0);
});

test('proposal budget exhausts the outer design loop terminally', () => {
  const cfg = { ...DEFAULT_CONFIG, maxProposals: 3 };
  const { service } = createEvaluator(cfg);
  for (let i = 0; i < cfg.maxProposals; i += 1) {
    assert.equal(service.recordProposal('budget', weak('w' + i)).accepted, false);
  }
  const blocked = service.recordProposal('budget', strong('late'));
  assert.equal(blocked.accepted, false);
  assert.equal(blocked.done, true);
  assert.ok(/budget|exhaust|done|termin/i.test(JSON.stringify(blocked)));
  const snap = service.snapshot('budget');
  assert.equal(snap.accepted.length, 0);
  assert.ok(snap.rejectedProposals.length >= cfg.maxProposals);
  assert.equal(snap.done, true);
});

test('terminated e-value sequence refuses later p-values without aggregating', () => {
  const { service } = createEvaluator({ ...DEFAULT_CONFIG, alpha: 0.1, kappa: 0.5, maxTests: 5 });
  const first = service.recordPValue('seq', 0.01);
  const second = service.recordPValue('seq', 0.01);
  assert.equal(first.rejected, false);
  assert.equal(second.rejected, true);
  assert.equal(second.done, true);
  const refused = service.recordPValue('seq', 0.01);
  assert.equal(refused.done, true);
  assert.equal(refused.added, false);
  assert.ok(/termin|done|complete|exhaust/i.test(JSON.stringify(refused)));
  const snap = service.snapshot('seq');
  assert.equal(snap.pValues.length, 2);
  assert.equal(snap.eValue, first.eValue * first.eValue);
});

test('evaluation tool schema is model-visible and carries proposal fields and pValue', () => {
  const parameters = evaluationToolParameters();
  assert.equal(parameters.type, 'object');
  assert.ok(parameters.required.includes('action'));
  assert.deepEqual(parameters.action ? [] : parameters.properties.action.enum, ['propose', 'test']);
  for (const field of ['key', 'nullImpliedByMainNull', 'dataAvailable', 'implication', 'mechanism', 'predictive', 'feasibility']) {
    assert.ok(parameters.properties[field], 'the proposal input must expose ' + field);
  }
  assert.ok(parameters.properties.pValue, 'the test input must expose pValue');
});

test('evaluation tool returns structured JSON decisions for one Agent session', async () => {
  const { service } = createEvaluator(DEFAULT_CONFIG);
  const tool = createEvaluationTool(service);
  assert.equal(tool.name, TOOL_NAME);
  assert.ok(/proposal/i.test(tool.description));
  assert.ok(/p-?value|e-?value/i.test(tool.description));

  const exec = { agent: { id: 'tool-session' } };
  const decide = async (args) => JSON.parse(JSON.stringify(await tool.execute(args, exec)));

  const weakDecision = await decide({ action: 'propose', ...weak('t1') });
  assert.equal(weakDecision.accepted, false);
  assert.equal(weakDecision.stage, 'relevance');
  assert.ok(weakDecision.reasons.some((r) => /relevance|threshold/i.test(r)));

  const strongDecision = await decide({ action: 'propose', ...strong('t2') });
  assert.equal(strongDecision.accepted, true);

  const firstTest = await decide({ action: 'test', pValue: 0.01 });
  const secondTest = await decide({ action: 'test', pValue: 0.01 });
  assert.equal(firstTest.rejected, false);
  assert.equal(secondTest.rejected, true);
  const refused = await decide({ action: 'test', pValue: 0.01 });
  assert.equal(refused.done, true);
  assert.equal(refused.added, false);

  // The tool refuses calls that are not bound to a real Agent session.
  let unbound = false;
  try {
    await tool.execute({ action: 'test', pValue: 0.01 }, {});
  } catch {
    unbound = true;
  }
  assert.equal(unbound, true);

  const snap = service.snapshot('tool-session');
  assert.equal(snap.accepted.length, 1);
  assert.equal(snap.rejectedProposals.length, 1);
  assert.equal(snap.pValues.length, 2);
});

// runtimeCheck runs inside a real DSH profile with the already-installed
// service. It must never call apply() again on the same context.
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');
  assert.equal(typeof ctx.provide, 'function', 'ctx.provide required');
  assert.deepEqual(inject, ['tools'], 'the Entry must inject the native tools service');

  const service = ctx.reflect.get('popperEvalFeedback');
  assert.ok(service && typeof service === 'object', 'the installed Entry must provide popperEvalFeedback');
  for (const method of ['scoreProposal', 'criticCheck', 'gateProposal', 'pToE', 'aggregateEValues', 'recordProposal', 'recordPValue', 'snapshot']) {
    assert.equal(typeof service[method], 'function', 'the service must expose ' + method + '()');
  }
  const cfg = service.config;
  assert.ok(cfg.alpha > 0 && cfg.alpha < 1, 'alpha in (0,1)');
  assert.ok(cfg.kappa > 0 && cfg.kappa < 1, 'kappa in (0,1)');
  assert.ok(cfg.relevanceThreshold > 0 && cfg.relevanceThreshold <= 1, 'relevanceThreshold in (0,1]');

  // The evaluation tool must be model-visible, not only internally held.
  const schemas = ctx.tools.schemas();
  assert.ok(Array.isArray(schemas) && schemas.length > 0, 'ctx.tools.schemas must expose the model-visible tools');
  const matches = schemas.filter((candidate) => candidate && candidate.name === TOOL_NAME);
  assert.equal(matches.length, 1, 'exactly one model-visible evaluation tool must be registered');
  const tool = ctx.tools.get(TOOL_NAME);
  assert.ok(tool && typeof tool.execute === 'function', 'the evaluation tool must be executable');

  // Real session and real published events.
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create required');
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && session.id, 'a real session is created');
  await session.append('step/start', { turn: 0, step: 0 });
  await session.append('step/end', { turn: 0, step: 0 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const observed = service.snapshot(session.id);
  assert.ok(observed.events >= 2, 'session/event must be observed from the native session');

  // Gate a strong and a weak proposal through the installed service.
  const accepted = service.recordProposal(session.id, strong('native-strong'));
  assert.equal(accepted.accepted, true, 'strong proposal accepted');
  const rejected = service.recordProposal(session.id, weak('native-weak'));
  assert.equal(rejected.accepted, false, 'weak proposal rejected');
  assert.equal(rejected.stage, 'relevance');
  assert.ok(rejected.score < cfg.relevanceThreshold, 'weak proposal scores below the threshold');
  assert.ok(rejected.reasons.some((r) => /relevance|threshold/i.test(r)), 'rejection states the relevance rule');

  const critic = service.recordProposal(session.id, { key: 'native-missing', nullImpliedByMainNull: false, dataAvailable: false });
  assert.equal(critic.stage, 'critic');
  assert.ok(critic.reasons.some((r) => /null/i.test(r)));
  assert.ok(critic.reasons.some((r) => /data/i.test(r)));

  // The same tool, called with the real session identity, drives the loop.
  const exec = { agent: session, signal: new AbortController().signal, callId: 'native-1', name: TOOL_NAME, arguments: {} };
  const toolStrong = await tool.execute({ action: 'propose', ...strong('native-tool-strong') }, exec);
  assert.equal(toolStrong.accepted, true, 'tool accepts the strong proposal');
  const toolWeak = await tool.execute({ action: 'propose', ...weak('native-tool-weak') }, exec);
  assert.equal(toolWeak.accepted, false, 'tool rejects the weak proposal');

  const eOne = service.pToE(0.01);
  assert.ok(eOne > 1 && eOne < 1 / cfg.alpha, 'the fixture p-value continues the sequence');
  const firstTest = await tool.execute({ action: 'test', pValue: 0.01 }, exec);
  assert.equal(firstTest.rejected, false);
  assert.ok(Math.abs(firstTest.eValue - eOne) < 1e-9, 'the tool reports the calibrated e-value');
  const secondTest = await tool.execute({ action: 'test', pValue: 0.01 }, exec);
  assert.equal(secondTest.rejected, true, 'the product reaches 1/alpha');
  assert.equal(secondTest.done, true);
  const refused = await tool.execute({ action: 'test', pValue: 0.01 }, exec);
  assert.equal(refused.done, true);
  assert.equal(refused.added, false);

  const after = service.snapshot(session.id);
  assert.equal(after.pValues.length, 2, 'the refused post-termination p-value is not aggregated');
  assert.ok(Math.abs(after.eValue - eOne * eOne) < 1e-9, 'the refused value does not change the e-value');
  assert.equal(after.rejected, true);
  assert.equal(after.done, true);
  assert.equal(after.accepted.length, 2);

  // Invalid input is rejected rather than silently accepted. This needs a
  // session whose sequence is still open: a terminated sequence refuses every
  // p-value before any calibration happens.
  const invalidSession = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const invalidExec = { agent: invalidSession, signal: new AbortController().signal, callId: 'native-2', name: TOOL_NAME, arguments: {} };
  let invalidThrew = false;
  try {
    await tool.execute({ action: 'test', pValue: 1.5 }, invalidExec);
  } catch {
    invalidThrew = true;
  }
  assert.equal(invalidThrew, true, 'out-of-range p-values must throw before any calibration');
  assert.equal(service.snapshot(invalidSession.id).pValues.length, 0, 'an invalid p-value must not be aggregated');

  // The proposal budget is finite and terminal on a separate session.
  const budgetSession = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  for (let i = 0; i < cfg.maxProposals; i += 1) {
    service.recordProposal(budgetSession.id, weak('budget-' + i));
  }
  const blocked = service.recordProposal(budgetSession.id, strong('budget-late'));
  assert.equal(blocked.accepted, false, 'no proposal may be accepted after the proposal budget');
  assert.equal(blocked.done, true, 'the exhausted proposal budget is terminal');
  const budgetSnapshot = service.snapshot(budgetSession.id);
  assert.equal(budgetSnapshot.accepted.length, 0);
  assert.equal(budgetSnapshot.done, true);
  assert.equal(budgetSnapshot.pValues.length, 0, 'p-values must not leak across sessions');
  assert.equal(service.snapshot(session.id).pValues.length, 2, 'the observed session keeps its own p-values');
}