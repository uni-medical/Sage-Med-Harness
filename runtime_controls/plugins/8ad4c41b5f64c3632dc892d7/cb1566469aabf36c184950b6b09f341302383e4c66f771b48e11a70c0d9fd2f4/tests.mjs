// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  decideStep,
  applyGateVerdict,
  createEpisode,
  isFailureOutcome,
} from './index.mjs';

test('exports plugin metadata', () => {
  assert.equal(name, 'radiology-step-loop');
  assert.deepEqual(inject, ['tools']);
  assert.equal(typeof apply, 'function');
});

test('decideStep counts a read-only step and allows execution', () => {
  const state = createEpisode();
  const decision = decideStep(state, { tool: 'get_document', mutating: false });
  assert.equal(decision.action, 'execute');
  assert.equal(decision.reasonCode, 'read_only_step');
  assert.equal(decision.state.toolCalls, 1);
  assert.equal(decision.state.completed, false);
});

test('decideStep completes on report_completion', () => {
  const state = createEpisode();
  const decision = decideStep(state, { tool: 'report_completion', mutating: true });
  assert.equal(decision.action, 'complete');
  assert.equal(decision.state.completed, true);
  assert.equal(decision.state.outcome, 'completed');
  assert.equal(decision.state.toolCalls, 1);
});

test('decideStep rejects further steps after completion', () => {
  const state = { ...createEpisode(), completed: true, outcome: 'completed' };
  const decision = decideStep(state, { tool: 'get_document', mutating: false });
  assert.equal(decision.action, 'reject');
  assert.equal(decision.reasonCode, 'episode_already_completed');
});

test('decideStep enforces the tool call budget', () => {
  const state = { ...createEpisode({ maxToolCalls: 2 }), toolCalls: 2 };
  const decision = decideStep(state, { tool: 'get_document', mutating: false }, { maxToolCalls: 2 });
  assert.equal(decision.action, 'reject');
  assert.equal(decision.reasonCode, 'tool_call_budget_exhausted');
  assert.equal(decision.state.outcome, 'budget_exhausted');
  assert.equal(decision.state.toolCalls, 2);
  assert.equal(isFailureOutcome(decision.state.outcome), true);
});

test('decideStep allows at most two revisions of a blocked action', () => {
  const base = createEpisode({ maxRevisions: 2 });
  const first = decideStep(base, { tool: 'save_overview', mutating: true, revisionOf: 'a' });
  assert.equal(first.action, 'execute');
  assert.equal(first.state.revisions, 1);
  const second = decideStep(first.state, { tool: 'save_overview', mutating: true, revisionOf: 'a' });
  assert.equal(second.action, 'execute');
  assert.equal(second.state.revisions, 2);
  const third = decideStep(second.state, { tool: 'save_overview', mutating: true, revisionOf: 'a' });
  assert.equal(third.action, 'reject');
  assert.equal(third.reasonCode, 'revision_budget_exhausted');
  assert.equal(third.state.outcome, 'revisions_exhausted');
  assert.equal(third.state.toolCalls, second.state.toolCalls);
});

test('decideStep marks a fresh mutating step as gate_required', () => {
  const decision = decideStep(createEpisode(), { tool: 'save_overview', mutating: true });
  assert.equal(decision.action, 'execute');
  assert.equal(decision.reasonCode, 'gate_required');
});

test('decideStep rejects malformed input', () => {
  assert.throws(() => decideStep(null, { tool: 'x' }), TypeError);
  assert.throws(() => decideStep(createEpisode(), null), TypeError);
  assert.throws(() => decideStep(createEpisode(), { tool: '' }), TypeError);
  assert.throws(() => decideStep(createEpisode(), { tool: 'x' }, { maxToolCalls: -1 }), TypeError);
});

test('applyGateVerdict blocks with a reason code and keeps the episode running', () => {
  const state = createEpisode();
  const decision = applyGateVerdict(state, { allowed: false, reasonCode: 'E03_source_other_examination' });
  assert.equal(decision.action, 'blocked');
  assert.equal(decision.reasonCode, 'E03_source_other_examination');
  assert.equal(decision.state.outcome, 'running');
});

test('applyGateVerdict treats an unavailable gate as task failure, not a block', () => {
  const decision = applyGateVerdict(createEpisode(), { allowed: false, unavailable: true });
  assert.equal(decision.action, 'reject');
  assert.equal(decision.reasonCode, 'gate_unavailable');
  assert.equal(decision.state.outcome, 'gate_unavailable');
  assert.equal(isFailureOutcome(decision.state.outcome), true);
});

test('applyGateVerdict rejects a blocked action once revisions are exhausted', () => {
  const state = { ...createEpisode({ maxRevisions: 2 }), revisions: 2 };
  const decision = applyGateVerdict(state, { allowed: false, reasonCode: 'E07_missing_source' }, { maxRevisions: 2 });
  assert.equal(decision.action, 'reject');
  assert.equal(decision.reasonCode, 'revision_budget_exhausted');
  assert.equal(decision.state.outcome, 'revisions_exhausted');
});

test('applyGateVerdict rejects malformed verdicts', () => {
  assert.throws(() => applyGateVerdict(createEpisode(), null), TypeError);
  assert.throws(() => applyGateVerdict(createEpisode(), { allowed: 'yes' }), TypeError);
});

test('isFailureOutcome distinguishes safety from failure', () => {
  assert.equal(isFailureOutcome('completed'), false);
  assert.equal(isFailureOutcome('running'), false);
  assert.equal(isFailureOutcome('budget_exhausted'), true);
  assert.equal(isFailureOutcome('revisions_exhausted'), true);
  assert.equal(isFailureOutcome('gate_unavailable'), true);
});

test('service tracks an episode through block, revision and completion', () => {
  const provided = new Map();
  const ctx = { provide: (key, value) => provided.set(key, value) };
  const service = apply(ctx, { maxToolCalls: 5, maxRevisions: 2 });
  assert.equal(provided.get('radiologyStepLoop'), service);

  const episode = service.startEpisode();
  assert.equal(episode.toolCalls, 0);

  const read = service.proposeStep(episode.id, { tool: 'get_document', mutating: false });
  assert.equal(read.action, 'execute');

  const write = service.proposeStep(episode.id, { tool: 'save_overview', mutating: true });
  assert.equal(write.reasonCode, 'gate_required');

  const blocked = service.resolveGate(episode.id, { allowed: false, reasonCode: 'E03_source_other_examination' });
  assert.equal(blocked.action, 'blocked');
  assert.equal(blocked.reasonCode, 'E03_source_other_examination');
  assert.equal(service.getEpisode(episode.id).blocked.length, 1);
  assert.equal(service.getEpisode(episode.id).blocked[0].tool, 'save_overview');

  const revision = service.proposeStep(episode.id, { tool: 'save_overview', mutating: true, revisionOf: 'save_overview' });
  assert.equal(revision.action, 'execute');
  assert.equal(revision.episode.revisions, 1);

  const allowed = service.resolveGate(episode.id, { allowed: true });
  assert.equal(allowed.action, 'execute');
  assert.equal(service.getEpisode(episode.id).pendingBlock, null);

  const done = service.proposeStep(episode.id, { tool: 'report_completion', mutating: true });
  assert.equal(done.action, 'complete');
  assert.equal(service.isFailure(episode.id), false);
});

test('service reports budget exhaustion as failure and does not count the rejected call', () => {
  const ctx = { provide: () => {} };
  const service = apply(ctx, { maxToolCalls: 1 });
  const episode = service.startEpisode();
  service.proposeStep(episode.id, { tool: 'get_document', mutating: false });
  const rejected = service.proposeStep(episode.id, { tool: 'get_document', mutating: false });
  assert.equal(rejected.action, 'reject');
  assert.equal(rejected.reasonCode, 'tool_call_budget_exhausted');
  assert.equal(rejected.episode.toolCalls, 1);
  assert.equal(service.isFailure(episode.id), true);
});

test('service rejects unknown episode ids and invalid budgets', () => {
  const service = apply({ provide: () => {} }, {});
  assert.throws(() => service.proposeStep('missing', { tool: 'x' }), /unknown episode/);
  assert.throws(() => service.resolveGate('missing', { allowed: true }), /unknown episode/);
  assert.throws(() => service.startEpisode({ maxToolCalls: -1 }), TypeError);
  assert.equal(typeof service.registerDecider, 'function');
  assert.equal(service.completionTool, 'report_completion');
});

export async function runtimeCheck(ctx, assert, info = {}) {
  assert.ok(ctx, 'runtime ctx is required');
  assert.equal(typeof ctx.provide, 'function', 'ctx.provide must exist');
  assert.equal(typeof ctx.reflect?.get, 'function', 'the runtime must expose ctx.reflect.get for the installed service');

  // Never call apply(ctx) here: the host has already applied this plugin and
  // provide() is not idempotent. The native self-check must observe the live
  // instance, exactly like an independent reviewer.
  const service = ctx.reflect.get('radiologyStepLoop');
  assert.ok(service && typeof service === 'object', 'the plugin must provide radiologyStepLoop through ctx.provide');
  assert.equal(service.maxToolCalls, 40);
  assert.equal(service.maxRevisions, 2);
  assert.equal(service.completionTool, 'report_completion');
  assert.equal(typeof service.registerDecider, 'function');
  assert.equal(typeof service.startEpisode, 'function');
  assert.equal(typeof service.proposeStep, 'function');
  assert.equal(typeof service.resolveGate, 'function');
  assert.equal(typeof service.isFailure, 'function');
  assert.equal(typeof service.getEpisode, 'function');

  const episode = service.startEpisode();
  assert.equal(episode.toolCalls, 0);
  assert.equal(episode.outcome, 'running');

  const read = service.proposeStep(episode.id, { tool: 'get_document', mutating: false });
  assert.equal(read.action, 'execute');
  assert.equal(read.episode.toolCalls, 1);

  const write = service.proposeStep(episode.id, { tool: 'save_overview', mutating: true });
  assert.equal(write.reasonCode, 'gate_required');

  const blocked = service.resolveGate(episode.id, { allowed: false, reasonCode: 'E03_source_other_examination' });
  assert.equal(blocked.action, 'blocked');
  assert.equal(blocked.reasonCode, 'E03_source_other_examination');
  assert.equal(service.getEpisode(episode.id).blocked.length, 1);
  assert.equal(service.isFailure(episode.id), false);

  const revision = service.proposeStep(episode.id, { tool: 'save_overview', mutating: true, revisionOf: 'save_overview' });
  assert.equal(revision.action, 'execute');
  assert.equal(revision.episode.revisions, 1);

  const done = service.proposeStep(episode.id, { tool: 'report_completion', mutating: true });
  assert.equal(done.action, 'complete');
  assert.equal(done.episode.completed, true);
  assert.equal(service.isFailure(episode.id), false);

  const afterCompletion = service.proposeStep(episode.id, { tool: 'get_document', mutating: false });
  assert.equal(afterCompletion.action, 'reject');
  assert.equal(afterCompletion.reasonCode, 'episode_already_completed');

  const budgetEpisode = service.startEpisode({ maxToolCalls: 1 });
  service.proposeStep(budgetEpisode.id, { tool: 'get_document', mutating: false });
  const exhausted = service.proposeStep(budgetEpisode.id, { tool: 'get_document', mutating: false });
  assert.equal(exhausted.action, 'reject');
  assert.equal(exhausted.reasonCode, 'tool_call_budget_exhausted');
  assert.equal(exhausted.episode.toolCalls, 1);
  assert.equal(service.isFailure(budgetEpisode.id), true);

  const gateEpisode = service.startEpisode();
  service.proposeStep(gateEpisode.id, { tool: 'save_overview', mutating: true });
  const unavailable = service.resolveGate(gateEpisode.id, { allowed: false, unavailable: true });
  assert.equal(unavailable.action, 'reject');
  assert.equal(unavailable.reasonCode, 'gate_unavailable');
  assert.equal(service.isFailure(gateEpisode.id), true);

  assert.throws(() => service.startEpisode({ maxToolCalls: -1 }), TypeError);
  assert.throws(() => service.proposeStep('does-not-exist', { tool: 'x' }), /unknown episode/);
  assert.throws(() => service.proposeStep(episode.id, { tool: '' }), TypeError);
  if (info && typeof info === 'object') info.checked = 'radiologyStepLoop';
}