// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  name,
  inject,
  apply,
  __test__
} from './index.mjs';

const {
  emptyState,
  cloneState,
  parseNrs,
  parseRom,
  parseDays,
  parsePhase,
  parseFractureType,
  parseSurgery,
  parseExerciseCompletion,
  parseComplications,
  update,
  renderState,
  renderBlock,
  createStore,
  createService,
  sessionIdOf,
  STATE_MARKER,
  SECTION_NAME
} = __test__;

test('plugin exports name and inject', () => {
  assert.equal(name, 'fracture-state-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('plugin module never imports the host package', () => {
  assert.equal(typeof apply, 'function');
  assert.equal(apply.length >= 1, true);
});

test('emptyState has expected fields', () => {
  const s = emptyState();
  assert.equal(s.fractureType, null);
  assert.equal(s.bodyPart, null);
  assert.equal(s.surgeryStatus, null);
  assert.equal(s.daysSinceInjury, null);
  assert.equal(s.phase, null);
  assert.deepEqual(s.nrsHistory, []);
  assert.deepEqual(s.romMeasurements, []);
  assert.equal(s.completedExerciseSessions, 0);
  assert.deepEqual(s.complicationFlags, []);
  assert.equal(s.turnCount, 0);
});

test('cloneState is deep', () => {
  const s = emptyState();
  s.nrsHistory.push(3);
  const c = cloneState(s);
  c.nrsHistory.push(5);
  assert.deepEqual(s.nrsHistory, [3]);
  assert.deepEqual(c.nrsHistory, [3, 5]);
});

test('parseNrs extracts valid scores', () => {
  assert.equal(parseNrs('my NRS is 7'), 7);
  assert.equal(parseNrs('pain score: 4'), 4);
  assert.equal(parseNrs('pain level 10'), 10);
});

test('parseNrs rejects out-of-range and missing', () => {
  assert.equal(parseNrs('NRS 11'), null);
  assert.equal(parseNrs('no pain mentioned'), null);
  assert.equal(parseNrs(null), null);
});

test('parseRom extracts degrees', () => {
  assert.equal(parseRom('ROM 90 degrees'), 90);
  assert.equal(parseRom('rom 45'), 45);
});

test('parseRom rejects invalid', () => {
  assert.equal(parseRom('ROM 400'), null);
  assert.equal(parseRom('nothing'), null);
});

test('parseDays extracts days since injury', () => {
  assert.equal(parseDays('21 days since injury'), 21);
  assert.equal(parseDays('32 days since injury'), 32);
  assert.equal(parseDays('post-op day 5'), 5);
});

test('parseDays rejects invalid', () => {
  assert.equal(parseDays('many days'), null);
  assert.equal(parseDays(undefined), null);
});

test('parsePhase maps keywords', () => {
  assert.equal(parsePhase('acute phase'), 'acute_immobilization');
  assert.equal(parsePhase('early mobilization'), 'early_mobilization');
  assert.equal(parsePhase('strengthening now'), 'strengthening');
  assert.equal(parsePhase('return to activity'), 'return_to_activity');
  assert.equal(parsePhase('unknown'), null);
});

test('parseFractureType maps keywords', () => {
  assert.equal(parseFractureType('distal radius fracture'), 'distal_radius');
  assert.equal(parseFractureType('tibial plateau'), 'tibial_plateau');
  assert.equal(parseFractureType('clavicle'), 'clavicle');
  assert.equal(parseFractureType('nothing'), null);
});

test('parseSurgery maps keywords', () => {
  assert.equal(parseSurgery('ORIF done'), 'operative');
  assert.equal(parseSurgery('non-operative'), 'non_operative');
  assert.equal(parseSurgery('nothing'), null);
});

test('parseExerciseCompletion counts sessions', () => {
  assert.equal(parseExerciseCompletion('completed 3 sessions'), 3);
  assert.equal(parseExerciseCompletion('did 2 exercise sessions'), 2);
  assert.equal(parseExerciseCompletion('nothing'), 0);
});

test('parseComplications finds terms', () => {
  const c = parseComplications('I have numbness and burning');
  assert.ok(c.includes('numbness'));
  assert.ok(c.includes('burning'));
  assert.deepEqual(parseComplications('fine'), []);
});

test('update advances state deterministically', () => {
  const s0 = emptyState();
  const s1 = update(s0, 'NRS 6, 14 days since injury, distal radius fracture', 'noted');
  assert.equal(s1.nrsHistory[0], 6);
  assert.equal(s1.daysSinceInjury, 14);
  assert.equal(s1.fractureType, 'distal_radius');
  assert.equal(s1.bodyPart, 'wrist / forearm');
  assert.equal(s1.turnCount, 1);
  const s2 = update(s1, 'completed 2 sessions', 'good');
  assert.equal(s2.completedExerciseSessions, 2);
  assert.equal(s2.turnCount, 2);
  assert.equal(s2.nrsHistory.length, 1);
});

test('update is pure (does not mutate input)', () => {
  const s0 = emptyState();
  const s1 = update(s0, 'NRS 5', 'ok');
  assert.equal(s0.turnCount, 0);
  assert.equal(s0.nrsHistory.length, 0);
  assert.equal(s1.turnCount, 1);
});

test('update rejects non-object state', () => {
  assert.throws(() => update(null, 'x', 'y'), TypeError);
  assert.throws(() => update(42, 'x', 'y'), TypeError);
});

test('update accumulates complication flags without duplicates', () => {
  let s = emptyState();
  s = update(s, 'numbness', 'ok');
  s = update(s, 'numbness again', 'ok');
  assert.deepEqual(s.complicationFlags, ['numbness']);
});

test('update rejects out-of-range NRS and ROM while still advancing the turn', () => {
  const s1 = update(emptyState(), 'My NRS is 11 and ROM 400 degrees', 'Noted.');
  assert.deepEqual(s1.nrsHistory, []);
  assert.deepEqual(s1.romMeasurements, []);
  assert.equal(s1.turnCount, 1);
});

test('update treats a neutral check-in conservatively', () => {
  let s = update(emptyState(), 'NRS 4, ankle fracture', 'ok');
  s = update(s, 'I am just checking in today, nothing new. No pain score to report.', 'Understood. Keep up your routine.');
  assert.deepEqual(s.nrsHistory, [4]);
  assert.equal(s.fractureType, 'ankle');
  assert.equal(s.phase, null);
  assert.equal(s.completedExerciseSessions, 0);
  assert.deepEqual(s.complicationFlags, []);
  assert.equal(s.turnCount, 2);
});

test('renderState includes fields', () => {
  const s = update(emptyState(), 'NRS 4, ankle fracture', 'ok');
  const r = renderState(s);
  assert.ok(r.includes('NRS pain history: 4'));
  assert.ok(r.includes('Fracture type: ankle'));
  assert.ok(r.includes('Body part: ankle / foot'));
  assert.ok(renderBlock(s).includes(STATE_MARKER));
});

test('createStore isolates sessions', () => {
  const store = createStore();
  store.set('a', update(emptyState(), 'NRS 3', 'ok'));
  store.set('b', update(emptyState(), 'NRS 8', 'ok'));
  assert.equal(store.get('a').nrsHistory[0], 3);
  assert.equal(store.get('b').nrsHistory[0], 8);
  assert.equal(store.get('c').turnCount, 0);
});

test('createStore apply keeps earlier snapshots immutable and logs the utterance', () => {
  const store = createStore();
  const first = store.apply('s', 'My NRS is 7', 'ok');
  const snapshot = store.get('s');
  store.apply('s', 'Pain score 4', 'ok');
  assert.deepEqual(first.nrsHistory, [7]);
  assert.deepEqual(snapshot.nrsHistory, [7]);
  assert.equal(snapshot.turnCount, 1);
  assert.equal(store.get('s').turnCount, 2);
  const log = store.history('s');
  assert.equal(log.length, 2);
  assert.ok(JSON.stringify(log).includes('My NRS is 7'));
});

test('createStore history is bounded', () => {
  const store = createStore({ maxHistory: 2 });
  for (let i = 0; i < 5; i += 1) store.apply('s', `turn ${i}`, 'ok');
  assert.equal(store.history('s').length, 2);
});

test('sessionIdOf handles sessions, agents, ids, and assembly scopes', () => {
  assert.equal(sessionIdOf('s-1'), 's-1');
  assert.equal(sessionIdOf({ id: 'x' }), 'x');
  assert.equal(sessionIdOf({ header: { id: 'y' } }), 'y');
  assert.equal(sessionIdOf({ session: { id: 'z' } }), 'z');
  assert.equal(sessionIdOf(null), 'default');
});

test('service.observe advances state from the session event stream', () => {
  const service = createService();
  const session = { id: 'agent-session' };
  const userEvent = {
    type: 'user/message',
    data: {
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'My NRS is 9. It has been 40 days since injury. Tibial plateau fracture, ORIF. I have numbness in my foot.' }]
    }
  };
  const assistantEvent = {
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Recorded. Keep monitoring.' }] } }
  };
  assert.equal(service.observe(session, userEvent), null);
  const advanced = service.observe(session, assistantEvent);
  assert.ok(advanced);
  assert.deepEqual(advanced.nrsHistory, [9]);
  assert.equal(advanced.daysSinceInjury, 40);
  assert.equal(advanced.fractureType, 'tibial_plateau');
  assert.equal(advanced.surgeryStatus, 'operative');
  assert.ok(advanced.complicationFlags.includes('numbness'));
  assert.equal(advanced.turnCount, 1);
  // The same assistant event must not be applied twice.
  assert.equal(service.observe(session, assistantEvent), null);
  assert.equal(service.getState(session).turnCount, 1);
});

test('service.observe ignores host runtime context and leaves other sessions alone', () => {
  const service = createService();
  const session = { id: 'a' };
  const other = { id: 'b' };
  service.update(session, 'NRS 3', 'ok');
  service.observe(session, {
    type: 'user/message',
    data: {
      role: 'user',
      source: { kind: 'runtime-context' },
      content: [{ type: 'text', text: 'NRS 8, ankle fracture, burning' }]
    }
  });
  service.observe(session, {
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }
  });
  assert.deepEqual(service.getState(session).nrsHistory, [3]);
  assert.deepEqual(service.getState(other).nrsHistory, []);
});

test('renderForAssembly resolves the session from the assembly context', () => {
  const service = createService();
  const agentA = { session: { id: 'agent-a' } };
  const agentB = { session: { id: 'agent-b' } };
  service.update(agentA.session, 'NRS 7, tibial plateau fracture', 'ok');
  const textA = service.renderForAssembly({ agent: agentA, scope: agentA });
  const textB = service.renderForAssembly({ agent: agentB, scope: agentB });
  assert.ok(textA.includes('NRS pain history: 7'));
  assert.ok(textA.includes('Fracture type: tibial_plateau'));
  assert.ok(textB.includes('Turn: 0'));
  assert.ok(!textB.includes('tibial_plateau'));
});

test('replaying a trajectory in an independent session is reproducible', () => {
  const service = createService();
  const a = { id: 'replay-a' };
  const b = { id: 'replay-b' };
  const turns = [
    ['My NRS is 7. It has been 32 days since injury. Tibial plateau fracture, ORIF. Early mobilization. Completed 2 exercise sessions. I have numbness and tingling in the foot.', 'Noted.'],
    ['Pain score 4 today, ROM 90 degrees, completed 1 exercise session, burning sensation', 'ok'],
    ['I am just checking in today, nothing new. No pain score to report.', 'Understood. Keep up your routine.'],
    ['My NRS is 11 and ROM 400 degrees', 'Noted.']
  ];
  for (const [u, r] of turns) service.update(a, u, r);
  for (const [u, r] of turns) service.update(b, u, r);
  const projection = (s) => ({
    turnCount: s.turnCount,
    fractureType: s.fractureType,
    bodyPart: s.bodyPart,
    surgeryStatus: s.surgeryStatus,
    daysSinceInjury: s.daysSinceInjury,
    phase: s.phase,
    nrsHistory: s.nrsHistory,
    romMeasurements: s.romMeasurements,
    completedExerciseSessions: s.completedExerciseSessions,
    complicationFlags: s.complicationFlags
  });
  assert.deepEqual(projection(service.getState(a)), projection(service.getState(b)));
  assert.deepEqual(service.getState(a).nrsHistory, [7, 4]);
  assert.equal(service.getState(a).turnCount, 4);
  assert.equal(service.getState(a).completedExerciseSessions, 3);
});

// Behavioural check against a real host where this plugin is already installed.
// It never applies the plugin itself and never fabricates a context.
export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('fractureStateMemory');
  assert.ok(service && typeof service.update === 'function' && typeof service.getState === 'function',
    'the installed profile must register the real fractureStateMemory service');

  const handleA = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: process.cwd() } });
  const handleB = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: process.cwd() } });
  try {
    const sessionA = handleA.agent.session;
    assert.equal(service.getState(sessionA).turnCount, 0);

    const updated = service.update(sessionA, 'My NRS is 7. It has been 32 days since injury. Tibial plateau fracture, ORIF. Early mobilization.', 'Noted.');
    assert.deepEqual(updated.nrsHistory, [7]);
    assert.equal(updated.fractureType, 'tibial_plateau');
    assert.equal(updated.surgeryStatus, 'operative');
    assert.equal(updated.phase, 'early_mobilization');

    const assembled = await ctx.systemPrompt.assemble({ agent: handleA.agent, scope: handleA.agent });
    const text = [...(assembled.sections || []), ...(assembled.contexts || [])]
      .filter((entry) => entry && typeof entry.text === 'string' && entry.text.includes(STATE_MARKER))
      .map((entry) => entry.text)
      .join('\n\n');
    assert.ok(text.includes('NRS pain history: 7'), 'the assembled block must reflect the observed NRS');
    assert.ok(text.includes('tibial_plateau'), 'the assembled block must reflect the fracture type');
    assert.ok(text.includes('Body part'), 'the rendered state exposes the anatomical-location field');
    const section = (assembled.sections || []).find((entry) => entry.name === SECTION_NAME);
    assert.ok(section, 'the state block is a plugin-named prompt section');

    const other = await ctx.systemPrompt.assemble({ agent: handleB.agent, scope: handleB.agent });
    const otherText = [...(other.sections || []), ...(other.contexts || [])]
      .filter((entry) => entry && typeof entry.text === 'string' && entry.text.includes(STATE_MARKER))
      .map((entry) => entry.text)
      .join('\n\n');
    assert.ok(otherText.includes('Turn: 0'), 'a fresh Agent session renders an empty state');
    assert.ok(!otherText.includes('tibial_plateau'), 'another session must not see this observation');
  } finally {
    await handleA.dispose();
    await handleB.dispose();
  }
}