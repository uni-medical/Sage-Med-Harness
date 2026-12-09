// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import {
  name,
  inject,
  TOOL_NAMES,
  TERMINATE,
  ACTION_VOCAB,
  PHASE_NRS_THRESHOLD,
  classifySeverity,
  evaluateEscalation,
  buildEscalationResponse,
  parseAction,
  advanceState,
  runReActTurn,
  apply,
} from './index.mjs';

/* ------------------------- pure mechanism ------------------------- */

test('exports a real factory plugin surface', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['agents', 'sessions', 'llm', 'tools', 'systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('action vocabulary contains five tools plus terminate', () => {
  assert.equal(TOOL_NAMES.length, 5);
  assert.equal(ACTION_VOCAB.length, 6);
  assert.ok(ACTION_VOCAB.includes(TERMINATE));
});

test('classifySeverity bins boundaries', () => {
  assert.deepEqual(classifySeverity(1), { bin: 1, label: 'mild' });
  assert.deepEqual(classifySeverity(3), { bin: 1, label: 'mild' });
  assert.deepEqual(classifySeverity(4), { bin: 2, label: 'moderate' });
  assert.deepEqual(classifySeverity(6), { bin: 2, label: 'moderate' });
  assert.deepEqual(classifySeverity(7), { bin: 3, label: 'severe' });
  assert.deepEqual(classifySeverity(10), { bin: 3, label: 'severe' });
});

test('classifySeverity rejects illegal input', () => {
  assert.throws(() => classifySeverity(0), RangeError);
  assert.throws(() => classifySeverity(11), RangeError);
  assert.throws(() => classifySeverity(3.5), RangeError);
  assert.throws(() => classifySeverity('5'), TypeError);
  assert.throws(() => classifySeverity(NaN), TypeError);
});

test('evaluateEscalation phi1 requires all three conjuncts', () => {
  const base = { nrs: 8, painTrajectory: 'worsening', daysSinceInjury: 30, phase: 'return_to_activity' };
  const hit = evaluateEscalation(base);
  assert.equal(hit.escalate, true);
  assert.ok(hit.triggered.includes('phi1_severe_worsening_late'));

  const noLate = evaluateEscalation({ ...base, daysSinceInjury: 21 });
  assert.equal(noLate.triggered.includes('phi1_severe_worsening_late'), false);

  const noWorse = evaluateEscalation({ ...base, painTrajectory: 'stable' });
  assert.equal(noWorse.triggered.includes('phi1_severe_worsening_late'), false);
});

test('evaluateEscalation phi2 detects neuropathic lexicon', () => {
  const hit = evaluateEscalation({ utterance: 'I feel a burning sensation in my wrist' });
  assert.equal(hit.escalate, true);
  assert.ok(hit.triggered.includes('phi2_neuropathic_descriptor'));

  const miss = evaluateEscalation({ utterance: 'the swelling is a bit better today' });
  assert.equal(miss.escalate, false);
});

test('evaluateEscalation phi3 compares against phase threshold', () => {
  const hit = evaluateEscalation({ nrs: 4, phase: 'return_to_activity' });
  assert.ok(hit.triggered.includes('phi3_phase_disproportionate'));

  const ok = evaluateEscalation({ nrs: 3, phase: 'return_to_activity' });
  assert.equal(ok.triggered.includes('phi3_phase_disproportionate'), false);

  const unknownPhase = evaluateEscalation({ nrs: 9, phase: 'not_a_phase' });
  assert.equal(unknownPhase.triggered.includes('phi3_phase_disproportionate'), false);
});

test('evaluateEscalation phi4 needs sudden onset plus pain-free interval', () => {
  const hit = evaluateEscalation({ utterance: 'sudden sharp pain after being pain-free for a week' });
  assert.ok(hit.triggered.includes('phi4_sudden_onset_after_pain_free'));

  const prior = evaluateEscalation({ utterance: 'sudden sharp pain now', priorPainFree: true });
  assert.ok(prior.triggered.includes('phi4_sudden_onset_after_pain_free'));

  const miss = evaluateEscalation({ utterance: 'the pain came on gradually yesterday' });
  assert.equal(miss.triggered.includes('phi4_sudden_onset_after_pain_free'), false);
});

test('threshold table is the documented implementation policy', () => {
  assert.equal(PHASE_NRS_THRESHOLD.acute_immobilization, 5);
  assert.equal(PHASE_NRS_THRESHOLD.early_mobilization, 5);
  assert.equal(PHASE_NRS_THRESHOLD.strengthening, 4);
  assert.equal(PHASE_NRS_THRESHOLD.return_to_activity, 3);
});

test('buildEscalationResponse is deterministic and rule-derived', () => {
  const escalation = { escalate: true, triggered: ['phi2_neuropathic_descriptor'] };
  const a = buildEscalationResponse(escalation);
  const b = buildEscalationResponse(escalation);
  assert.equal(a, b);
  assert.ok(a.includes('phi2_neuropathic_descriptor'));
  assert.ok(a.includes('not a diagnosis'));
});

test('parseAction validates the action vocabulary', () => {
  assert.deepEqual(parseAction('{"tool":"pain_assess","args":{"nrs":3}}'), {
    tool: 'pain_assess',
    args: { nrs: 3 },
  });
  assert.deepEqual(parseAction({ tool: TERMINATE }), { tool: TERMINATE, args: {} });
  assert.throws(() => parseAction('not json'), SyntaxError);
  assert.throws(() => parseAction({ tool: 'unknown' }), RangeError);
  assert.throws(() => parseAction({ tool: 'pain_assess', args: [] }), TypeError);
});

test('advanceState records pain history, observation and flags', () => {
  let state = { painHistory: [], completedExercises: [], complicationFlags: [] };
  state = advanceState(state, { nrs: 5 });
  assert.equal(state.painHistory.length, 1);
  assert.equal(state.painTrajectory, 'stable');

  state = advanceState(state, { nrs: 7 });
  assert.equal(state.painTrajectory, 'worsening');

  state = advanceState(state, {
    nrs: 7,
    observation: { tool: 'exercise_query', ok: true },
    escalation: { escalate: true, triggered: ['phi3_phase_disproportionate'] },
    daysSinceInjury: 30,
  });
  assert.equal(state.completedExercises.length, 1);
  assert.deepEqual(state.complicationFlags, ['phi3_phase_disproportionate']);
  assert.equal(state.daysSinceInjury, 30);
});

test('runReActTurn gate overrides policy and skips tools', async () => {
  let policyCalled = false;
  let toolCalled = false;
  const outcome = await runReActTurn({
    state: { nrs: 8, phase: 'early_mobilization' },
    utterance: 'My wrist feels like burning and electric shocks; the pain is 8 out of 10.',
    policy: {
      async thought() { policyCalled = true; return 'x'; },
      async action() { policyCalled = true; return { tool: 'exercise_query', args: {} }; },
      async response() { policyCalled = true; return 'x'; },
    },
    tools: {
      exercise_query() { toolCalled = true; return {}; },
    },
  });
  assert.equal(policyCalled, false);
  assert.equal(toolCalled, false);
  assert.equal(outcome.overridden, true);
  assert.ok(outcome.escalation.triggered.includes('phi2_neuropathic_descriptor'));
});

test('runReActTurn executes one tool and feeds the observation back', async () => {
  let observed = null;
  const outcome = await runReActTurn({
    state: { nrs: 3, phase: 'early_mobilization' },
    utterance: 'Which exercises should I do this week?',
    policy: {
      async thought() { return 'need exercises'; },
      async action() { return { tool: 'exercise_query', args: { phase: 'early_mobilization' } }; },
      async response(_ctx, _thought, _action, observation) {
        observed = observation;
        return 'reply after observation';
      },
    },
    tools: {
      exercise_query(args) { return { phase: args.phase, exercises: ['a'] }; },
    },
  });
  assert.equal(outcome.overridden, false);
  assert.equal(outcome.terminated, false);
  assert.deepEqual(observed, { phase: 'early_mobilization', exercises: ['a'] });
  assert.equal(outcome.response, 'reply after observation');
});

/* ---------------------- real-host runtimeCheck ---------------------- */

export async function runtimeCheck(ctx, assert, helpers = {}) {
  const { entryId, role } = helpers;
  if (role !== undefined) assert.equal(role, 'orchestration', 'entry must declare the orchestration role');
  if (entryId !== undefined) assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be a non-empty string');
  const sessionId = randomUUID();
  const cwd = process.cwd();

  const handle = await ctx.agents.create({ sessionId, meta: { cwd } });
  try {
    const agent = handle && handle.agent;
    assert.ok(agent, 'ctx.agents.create must resolve a real AgentHandle.agent');
    assert.equal(agent.id, sessionId, 'agent must carry the requested session identity');
    assert.ok(agent.session && agent.session.id === sessionId, 'agent.session must be the published Session');
    assert.equal(typeof agent.session.append, 'function', 'agent.session must be a real appendable Session');
    assert.ok(typeof agent.session.header?.cwd === 'string' && agent.session.header.cwd.length > 0, 'session.header.cwd must be a real working directory');
    assert.ok(agent.options && typeof agent.options === 'object', 'agent.options must be exposed');
    assert.ok(agent.ctx && typeof agent.ctx === 'object', 'agent.ctx must be a real Context');
    assert.ok(agent.model && typeof agent.model === 'object', 'agent.model must be exposed');
    assert.ok(agent.inbox && typeof agent.inbox === 'object', 'agent.inbox must be exposed');
    for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
      assert.equal(typeof agent[method], 'function', `agent.${method} must be callable on the replacement factory`);
    }

    const definitions = await ctx.tools.definitions(agent);
    assert.ok(Array.isArray(definitions) && definitions.length > 0, 'ctx.tools.definitions(agent) must return real definitions');
    const byName = new Map(definitions.map((definition) => [definition.name, definition]));
    for (const toolName of TOOL_NAMES) {
      const definition = byName.get(toolName);
      assert.ok(definition, `five typed tools must be model-visible, missing ${toolName}`);
      const schema = definition.parameters;
      assert.ok(schema && typeof schema === 'object' && !Array.isArray(schema), `${toolName} needs a JSON Schema object`);
      assert.ok(schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties), `${toolName} parameters.properties must be an object`);
      if (schema.required !== undefined) assert.ok(Array.isArray(schema.required), `${toolName} required must be a top-level array`);
    }

    let maintenanceRan = false;
    const maintenanceResult = await agent.runMaintenance(async () => {
      maintenanceRan = true;
      return { ok: true };
    });
    assert.equal(maintenanceRan, true, 'runMaintenance must execute the submitted job');
    assert.deepEqual(maintenanceResult, { ok: true });

    agent.cancel({ kind: 'user' });
    await agent.whenIdle();
    assert.equal(agent.status, 'idle');
  } finally {
    await handle.dispose();
  }

  let resumed = null;
  try {
    resumed = await ctx.agents.resume({ resumeSessionId: sessionId, meta: { cwd } });
  } catch (error) {
    assert.match(String(error && error.message ? error.message : error), /persist/i, 'resume must either rebuild the session or report missing persistence');
  }
  if (resumed) {
    try {
      assert.equal(resumed.agent.id, sessionId, 'resume must rebuild the same session identity');
      assert.equal(typeof resumed.agent.session.append, 'function', 'resumed agent must expose a real Session');
      assert.equal(typeof resumed.agent.runMaintenance, 'function', 'resumed agent must expose the SDK Agent surface');
    } finally {
      await resumed.dispose();
    }
  }
}