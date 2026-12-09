// LOCKED: false
// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  DEFAULT_STRATEGIES,
  TERMINAL_STRATEGY,
  normalizeStrategies,
  normalizeStrategy,
  canonicalStrategy,
  observe,
  classifyResponse,
  classifyResponseWithContext,
  think,
  act,
  correct,
  parseSegments,
  runTurn,
  canonicalRequestHeader,
  requestHeadersEqual,
  nextRequestHeaderEvent,
} from './index.mjs';

test('name and required runtime services are declared', () => {
  assert.equal(name, 'otac-orchestration');
  assert.deepEqual(inject, ['agents', 'sessions', 'llm', 'systemPrompt']);
});

test('normalizeStrategies keeps order, dedupes, requires Pause', () => {
  const s = normalizeStrategies(['Instruction', 'Instruction', 'Pause']);
  assert.deepEqual([...s], ['Instruction', 'Pause']);
  assert.throws(() => normalizeStrategies(['Instruction']), /terminal strategy/);
  assert.throws(() => normalizeStrategies([]), /non-empty array/);
  assert.throws(() => normalizeStrategies('Instruction'), /non-empty array/);
});

test('strategy labels survive model spelling differences', () => {
  assert.equal(normalizeStrategy('Full-Assistance'), 'full-assistance');
  assert.equal(canonicalStrategy('full_assistance'), 'Full-Assistance');
  assert.equal(canonicalStrategy('HALF ASSISTANCE'), 'Half-Assistance');
  assert.equal(canonicalStrategy('Reinforcement'), 'Reinforcement');
  assert.equal(canonicalStrategy('not-a-strategy'), null);
});

test('classifyResponse handles empty, unresponsive, and live text', () => {
  assert.equal(classifyResponse(''), 'Unresponsive');
  assert.equal(classifyResponse('   '), 'Unresponsive');
  assert.equal(classifyResponse('没有给出任何回答'), 'Unresponsive');
  assert.equal(classifyResponse('apple'), 'Relevant');
  assert.throws(() => classifyResponse(null), /must be a string/);
});

test('classifyResponseWithContext detects repetition only with prior text', () => {
  assert.equal(classifyResponseWithContext('apple', 'do you want an apple'), 'Repetitive');
  assert.equal(classifyResponseWithContext('apple', 'what color'), 'Relevant');
  assert.equal(classifyResponseWithContext('', 'what color'), 'Unresponsive');
});

test('observe normalizes history and rejects bad input', () => {
  const o = observe({
    history: [{ speaker: 'doctor', text: 'hi' }],
    topic: 'fruit',
    childResponse: 'apple',
  });
  assert.equal(o.topic, 'fruit');
  assert.equal(o.responseType, 'Relevant');
  assert.equal(o.history.length, 1);
  assert.throws(() => observe(null), /must be an object/);
  assert.throws(() => observe({ history: 'x', topic: 't' }), /history must be an array/);
  assert.throws(() => observe({ history: [], topic: '' }), /topic must be a non-empty string/);
});

test('observe carries the unresponsive branch into the decision input', () => {
  const o = observe({ history: [], topic: '水果', childResponse: '孩子低着头，没有给出任何回答' });
  assert.equal(o.responseType, 'Unresponsive');
  assert.equal(o.unresponsive, true);
  assert.equal(o.relevant, false);
});

test('think selects the relevant plan, then forces Pause after Instruction', () => {
  const observation = observe({ history: [], topic: 't', childResponse: 'apple' });
  const first = think({ observation, past: [], strategies: DEFAULT_STRATEGIES });
  assert.equal(first.strategy, 'Reinforcement');
  assert.equal(first.forced, false);
  assert.deepEqual([...first.cot], [
    'contextual-anchoring',
    'intra-turn-state-tracking',
    'clinical-rule-application',
    'action-planning',
  ]);
  const second = think({ observation, past: ['Reinforcement'], strategies: DEFAULT_STRATEGIES });
  assert.equal(second.strategy, 'Instruction');
  const third = think({ observation, past: ['Reinforcement', 'Instruction'], strategies: DEFAULT_STRATEGIES });
  assert.equal(third.strategy, TERMINAL_STRATEGY);
  assert.equal(third.forced, true);
});

test('think switches plan for an unresponsive child', () => {
  const observation = observe({ history: [], topic: 't', childResponse: '' });
  const first = think({ observation, past: [], strategies: DEFAULT_STRATEGIES });
  assert.equal(first.strategy, 'Half-Assistance');
  const second = think({ observation, past: ['Half-Assistance'], strategies: DEFAULT_STRATEGIES });
  assert.equal(second.strategy, 'Full-Assistance');
});

test('think never repeats a used strategy', () => {
  const observation = observe({ history: [], topic: 't', childResponse: 'apple' });
  const d = think({
    observation,
    past: ['Reinforcement', 'Instruction'],
    strategies: DEFAULT_STRATEGIES,
  });
  assert.notEqual(d.strategy, 'Reinforcement');
  assert.notEqual(d.strategy, 'Instruction');
});

test('think returns Pause when no unused strategy remains', () => {
  const observation = observe({ history: [], topic: 't', childResponse: 'apple' });
  const past = DEFAULT_STRATEGIES.filter((s) => s !== TERMINAL_STRATEGY);
  const d = think({ observation, past, strategies: DEFAULT_STRATEGIES });
  assert.equal(d.strategy, TERMINAL_STRATEGY);
  assert.equal(d.forced, true);
});

test('think rejects malformed input', () => {
  assert.throws(() => think(null), /must be an object/);
  assert.throws(() => think({ observation: {}, past: 'x' }), /past must be an array/);
  assert.throws(() => think({ observation: null, past: [] }), /observation must be an object/);
});

test('act selects strategy-specific template and rejects unknown', () => {
  const a = act({ strategy: 'Reinforcement' });
  assert.match(a.prompt, /praise/);
  assert.throws(() => act({ strategy: 'Nope' }), /no act template/);
  assert.throws(() => act({ strategy: '' }), /non-empty string/);
});

test('correct keeps only matching segments and drops the rest', () => {
  const r = correct({
    strategy: 'Reinforcement',
    segments: [
      { strategy: 'Reinforcement', text: 'Great job!' },
      { strategy: 'Instruction', text: 'What color?' },
    ],
  });
  assert.equal(r.text, 'Great job!');
  assert.equal(r.keptCount, 1);
  assert.equal(r.droppedCount, 1);
  assert.throws(() => correct({ strategy: 'X', segments: 'no' }), /segments must be an array/);
});

test('correct honors the frozen JSON segment contract', () => {
  const raw = JSON.stringify({
    segments: [
      { strategy: 'Half-Assistance', text: 'Is it a fruit that is red?' },
      { strategy: 'Full-Assistance', text: 'I will say it with you: apple.' },
    ],
  });
  const parsed = parseSegments(raw);
  assert.ok(Array.isArray(parsed));
  const r = correct({ strategy: 'Half-Assistance', segments: parsed });
  assert.equal(r.text, 'Is it a fruit that is red?');
  assert.equal(r.keptCount, 1);
  assert.equal(r.droppedCount, 1);
});

test('parseSegments accepts fenced JSON and rejects plain prose', () => {
  const raw = '```json\n{"segments":[{"strategy":"Instruction","text":"Try again."}]}\n```';
  const parsed = parseSegments(raw);
  assert.equal(parsed?.[0]?.strategy, 'Instruction');
  assert.equal(parsed?.[0]?.text, 'Try again.');
  assert.equal(parseSegments('I will wait for you.'), null);
});

test('runTurn terminates and never stacks instructions', () => {
  const r = runTurn({
    history: [],
    topic: 'fruit',
    childResponse: 'apple',
    strategies: DEFAULT_STRATEGIES,
  });
  assert.equal(r.terminated, true);
  const strategies = r.steps
    .filter((s) => s.phase === 'think-act-correct')
    .map((s) => s.strategy);
  assert.deepEqual(strategies, ['Reinforcement', 'Instruction']);
  for (let i = 1; i < strategies.length; i += 1) {
    assert.notEqual(strategies[i], strategies[i - 1]);
  }
  assert.ok(!strategies.includes(TERMINAL_STRATEGY));
});

test('runTurn uses the assistance branch for an unresponsive child', () => {
  const r = runTurn({ history: [], topic: '水果', childResponse: '没有给出任何回答' });
  assert.equal(r.terminated, true);
  assert.deepEqual(
    r.steps.filter((s) => s.phase === 'think-act-correct').map((s) => s.strategy),
    ['Half-Assistance', 'Full-Assistance'],
  );
});

test('runTurn rejects bad maxSteps', () => {
  assert.throws(
    () => runTurn({ history: [], topic: 't', childResponse: '', maxSteps: 0 }),
    /positive integer/,
  );
});

test('canonicalRequestHeader matches the DSH fold shape', () => {
  const config = { provider: 'p', model: 'm', maxTokens: 64 };
  assert.deepEqual(canonicalRequestHeader({ config, tools: [] }), { config });
  assert.deepEqual(canonicalRequestHeader({ config, adapterDefaults: {} }), { config });
  assert.deepEqual(
    canonicalRequestHeader({ config, adapterDefaults: { maxTokens: true } }),
    { config, adapterDefaults: { maxTokens: true } },
  );
  assert.throws(() => canonicalRequestHeader(null), /must be an object/);
  assert.throws(() => canonicalRequestHeader({ config: { model: 'm' } }), /provider/);
  assert.throws(() => canonicalRequestHeader({ config: { provider: 'p', model: '' } }), /model/);
});

test('requestHeadersEqual compares config, defaults, and ordered tools', () => {
  const a = { config: { provider: 'p', model: 'm', maxTokens: 64 } };
  const reordered = { config: { maxTokens: 64, model: 'm', provider: 'p' } };
  assert.equal(requestHeadersEqual(a, reordered), true);
  assert.equal(requestHeadersEqual(a, { config: { provider: 'p', model: 'm' } }), false);
  assert.equal(requestHeadersEqual(a, { config: a.config, adapterDefaults: { maxTokens: true } }), false);
  const toolA = { name: 'a', description: 'a', inputSchema: { type: 'object' } };
  const toolB = { name: 'b', description: 'b', inputSchema: { type: 'object' } };
  assert.equal(requestHeadersEqual({ config: a.config, tools: [toolA, toolB] }, { config: a.config, tools: [toolA, toolB] }), true);
  assert.equal(requestHeadersEqual({ config: a.config, tools: [toolA, toolB] }, { config: a.config, tools: [toolB, toolA] }), false);
});

test('nextRequestHeaderEvent logs initial, resume, change, series, and no-op', () => {
  const header = { config: { provider: 'p', model: 'm' } };
  const first = nextRequestHeaderEvent({ header, baseline: undefined, logged: false, startsSeries: true });
  assert.deepEqual(first, { header, reason: 'initial', startsSeries: true });
  assert.equal(nextRequestHeaderEvent({ header, baseline: undefined, logged: true, startsSeries: false }).reason, 'change');
  const resumed = nextRequestHeaderEvent({ header, baseline: { config: { provider: 'p', model: 'm' } }, logged: false });
  assert.deepEqual(resumed, { header, reason: 'resume' });
  const changed = nextRequestHeaderEvent({
    header,
    baseline: { config: { provider: 'p', model: 'other' } },
    logged: true,
  });
  assert.deepEqual(changed, { header, reason: 'change' });
  const series = nextRequestHeaderEvent({
    header,
    baseline: { config: { provider: 'p', model: 'm' } },
    logged: true,
    startsSeries: true,
  });
  assert.deepEqual(series, { header, reason: 'series' });
  assert.equal(nextRequestHeaderEvent({
    header,
    baseline: { config: { provider: 'p', model: 'm' } },
    logged: true,
    startsSeries: false,
  }), null);
  assert.throws(() => nextRequestHeaderEvent({ header: {}, baseline: undefined, logged: false }), /config must be an object/);
});
/* ------------------------------------------------------------------ *
 * runtimeCheck: cheap self-check in a real DSH Profile. The frozen
 * independent check remains the admission authority; this self-check only
 * proves that the package's AgentFactory publishes a real Agent handle.
 * ------------------------------------------------------------------ */
export async function runtimeCheck(ctx, assert, options = {}) {
  if (options.role !== undefined) assert.equal(options.role, 'orchestration');
  assert.ok(ctx && ctx.agents, 'ctx.agents must be available');
  const registry = ctx.agents;
  assert.equal(typeof registry.create, 'function', 'real agents.create is required');
  assert.equal(typeof registry.get, 'function', 'real agents.get is required');

  const created = [];
  const off = typeof ctx.on === 'function'
    ? ctx.on('agent/created', (payload) => created.push(payload?.agent ?? payload))
    : undefined;
  const sessionId = `otac-self-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const handle = await registry.create({ sessionId, meta: { cwd: process.cwd() } });
  try {
    assert.ok(handle && handle.agent, 'create must return an Agent handle');
    const agent = handle.agent;
    assert.equal(agent.id, sessionId, 'Agent id must equal the prepared session id');
    assert.equal(agent.session?.id, sessionId, 'Agent must own its real session');
    for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
      assert.equal(typeof agent[method], 'function', `Agent.${method} must be callable`);
    }
    assert.equal(typeof agent.model?.current, 'function', 'Agent model selection must be readable');
    assert.equal(typeof agent.inbox?.append, 'function', 'Agent inbox must be writable');
    assert.equal(registry.get(sessionId), agent, 'published Agent must be retrievable');
    assert.ok(created.some((item) => item?.id === sessionId), 'agent/created must announce the new Agent');
    const maintenance = await agent.runMaintenance(() => 'maintenance-ok');
    assert.equal(maintenance, 'maintenance-ok', 'maintenance callback result must be returned');
  } finally {
    off?.();
    await handle.dispose();
  }
  assert.equal(registry.get(sessionId), undefined, 'disposed Agent must leave the registry');
}
