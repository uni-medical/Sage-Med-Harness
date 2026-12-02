// LOCKED: false
// LOCKED: false
// LOCKED: false
/**
 * Deterministic tests for the host-independent half of this plugin.
 *
 * The Agent itself needs the DSH runtime (Session store, LLM, tool registry,
 * prompt assembly) and is verified against a real Profile by the review
 * checks; these tests only cover the pure step machine, prompt helpers,
 * checkpointing, and inbox-splice normalization that the Agent reuses.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatTimestamp,
  buildSystemPrompt,
  extractToolCalls,
  collectToolCalls,
  shouldTerminate,
  interpolatePromptText,
  renderAssembledPrompt,
  planToolBatch,
  executeToolBatch,
  appendToolResults,
  resolveSpliceRange,
  serializeCheckpoint,
  restoreCheckpoint,
  createCheckpointer,
  runReActTurn,
  apply,
  name,
  inject,
} from './index.mjs';

test('exports name, inject, and apply', () => {
  assert.equal(name, 'echo-react-graph-orchestrator');
  assert.deepEqual(inject, ['agents', 'sessions', 'llm', 'tools', 'systemPrompt']);
  assert.equal(typeof apply, 'function');
});

/* ------------------------------ timestamp ----------------------------- */

test('formatTimestamp formats positive offset', () => {
  const d = new Date(Date.UTC(2026, 2, 11, 7, 15, 0));
  assert.equal(formatTimestamp(d, 180), '2026-03-11T10:15:00+03:00');
});

test('formatTimestamp formats negative offset', () => {
  const d = new Date(Date.UTC(2026, 2, 11, 7, 15, 0));
  assert.equal(formatTimestamp(d, -300), '2026-03-11T02:15:00-05:00');
});

test('formatTimestamp formats half-hour offsets', () => {
  const d = new Date(Date.UTC(2026, 6, 1, 0, 0, 0));
  assert.equal(formatTimestamp(d, 330), '2026-07-01T05:30:00+05:30');
});

test('formatTimestamp rejects invalid date and out-of-range offset', () => {
  assert.throws(() => formatTimestamp(new Date('nope'), 0), TypeError);
  assert.throws(() => formatTimestamp('2026-01-01', 0), TypeError);
  assert.throws(() => formatTimestamp(new Date(), 900), RangeError);
  assert.throws(() => formatTimestamp(new Date(), -900), RangeError);
  assert.throws(() => formatTimestamp(new Date(), 1.5), RangeError);
});

test('buildSystemPrompt appends the timestamp line', () => {
  const d = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));
  assert.equal(buildSystemPrompt('BASE', d, 0), 'BASE\n\nCurrent time: 2026-01-01T00:00:00+00:00');
});

test('buildSystemPrompt keeps the base prompt verbatim', () => {
  const base = 'line one\n\nline two {{not_a_variable}}';
  const out = buildSystemPrompt(base, new Date(Date.UTC(2026, 0, 1, 0, 0, 0)), 0);
  assert.ok(out.startsWith(base), 'base prompt must be preserved');
  assert.match(out, /^line one\n\nline two \{\{not_a_variable\}\}\n\nCurrent time: /);
});

test('buildSystemPrompt rejects non-string base', () => {
  assert.throws(() => buildSystemPrompt(null, new Date(), 0), TypeError);
  assert.throws(() => buildSystemPrompt(42, new Date(), 0), TypeError);
});

/* ---------------------------- tool parsing ---------------------------- */

test('extractToolCalls returns [] for messages without calls', () => {
  assert.deepEqual(extractToolCalls({ role: 'assistant', content: 'hi' }), []);
  assert.deepEqual(extractToolCalls({ role: 'assistant', toolCalls: null }), []);
});

test('extractToolCalls normalizes calls and fills defaults', () => {
  const calls = extractToolCalls({
    role: 'assistant',
    toolCalls: [{ name: 'log_symptom', arguments: { severity: 8 } }, { id: 'x', name: 'list_meds' }],
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].id, 'call_0');
  assert.equal(calls[0].name, 'log_symptom');
  assert.deepEqual(calls[0].arguments, { severity: 8 });
  assert.equal(calls[1].id, 'x');
  assert.deepEqual(calls[1].arguments, {});
});

test('extractToolCalls rejects malformed calls', () => {
  assert.throws(() => extractToolCalls(null), TypeError);
  assert.throws(() => extractToolCalls({ toolCalls: [{ arguments: {} }] }), TypeError);
  assert.throws(() => extractToolCalls({ toolCalls: [{ name: '' }] }), TypeError);
  assert.throws(() => extractToolCalls({ toolCalls: [{ name: 'a', arguments: [] }] }), TypeError);
  assert.throws(() => extractToolCalls({ toolCalls: 'x' }), TypeError);
});

test('collectToolCalls reads tool-call content blocks only', () => {
  const calls = collectToolCalls({
    role: 'assistant',
    content: [
      { type: 'text', text: 'let me look' },
      { type: 'tool-call', id: 'c1', name: 'search', arguments: '{"q":"x"}' },
      { type: 'reasoning', text: 'hmm' },
    ],
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 'c1');
  assert.equal(calls[0].arguments, '{"q":"x"}');
});

test('collectToolCalls returns [] without content blocks', () => {
  assert.deepEqual(collectToolCalls({ role: 'assistant' }), []);
  assert.deepEqual(collectToolCalls({ role: 'assistant', content: [] }), []);
  assert.deepEqual(collectToolCalls({ role: 'assistant', content: [{ type: 'text', text: 'done' }] }), []);
});

test('collectToolCalls rejects malformed tool-call blocks', () => {
  assert.throws(() => collectToolCalls(null), TypeError);
  assert.throws(() => collectToolCalls({ content: [{ type: 'tool-call', name: 'a', arguments: '{}' }] }), TypeError);
  assert.throws(() => collectToolCalls({ content: [{ type: 'tool-call', id: 'c', arguments: '{}' }] }), TypeError);
  assert.throws(() => collectToolCalls({ content: [{ type: 'tool-call', id: 'c', name: 'a', arguments: {} }] }), TypeError);
});

test('shouldTerminate follows the tool-call presence', () => {
  assert.equal(shouldTerminate({ role: 'assistant', content: 'done' }), true);
  assert.equal(shouldTerminate({ role: 'assistant', toolCalls: [{ name: 'a' }] }), false);
});

/* --------------------------- prompt assembly -------------------------- */

test('interpolatePromptText substitutes known variables only', () => {
  const variables = { patient: 'A', 'env.cwd': '/tmp' };
  assert.equal(interpolatePromptText('hi {{patient}}', variables), 'hi A');
  assert.equal(interpolatePromptText('hi {{ patient }}', variables), 'hi A');
  assert.equal(interpolatePromptText('hi {{env.cwd}}', variables), 'hi /tmp');
  assert.equal(interpolatePromptText('hi {{missing}}', variables), 'hi {{missing}}');
  assert.equal(interpolatePromptText('hi {{missing}}', null), 'hi {{missing}}');
});

test('interpolatePromptText stringifies non-string values and honours the opt-out', () => {
  assert.equal(interpolatePromptText('n={{n}}', { n: 7 }), 'n=7');
  assert.equal(interpolatePromptText('n={{n}}', { n: 7 }, false), 'n={{n}}');
  assert.throws(() => interpolatePromptText(null, {}), TypeError);
});

test('renderAssembledPrompt joins sections and drops empties', () => {
  const text = renderAssembledPrompt({
    sections: [
      { text: 'first {{v}}' },
      { text: '' },
      { text: '   ' },
      { text: 'literal {{v}}', interpolate: false },
      null,
    ],
    variables: { v: 'X' },
  });
  assert.equal(text, 'first X\n\n   \n\nliteral {{v}}');
});

test('renderAssembledPrompt renders an empty prompt without sections', () => {
  assert.equal(renderAssembledPrompt({ sections: [] }), '');
  assert.throws(() => renderAssembledPrompt(null), TypeError);
  assert.throws(() => renderAssembledPrompt({}), TypeError);
});

/* ---------------------------- tool batches ---------------------------- */

test('planToolBatch deduplicates identical calls', () => {
  const { batch, duplicates } = planToolBatch([
    { id: '1', name: 'a', arguments: { x: 1, y: 2 } },
    { id: '2', name: 'a', arguments: { y: 2, x: 1 } },
    { id: '3', name: 'b', arguments: {} },
  ]);
  assert.equal(batch.length, 2);
  assert.equal(duplicates.length, 1);
  assert.equal(duplicates[0].id, '2');
  assert.equal(duplicates[0].duplicateOf, '1');
});

test('planToolBatch rejects non-array input', () => {
  assert.throws(() => planToolBatch(null), TypeError);
});

test('executeToolBatch runs calls in parallel and captures failures', async () => {
  const order = [];
  let concurrent = 0;
  let peak = 0;
  const results = await executeToolBatch(
    [{ id: '1', name: 'slow', arguments: {} }, { id: '2', name: 'boom', arguments: {} }],
    async (call) => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await new Promise((resolve) => setImmediate(resolve));
      concurrent -= 1;
      order.push(call.name);
      if (call.name === 'boom') throw new Error('bad');
      return 'ok';
    },
  );
  assert.equal(peak, 2, 'both calls must be in flight at the same time');
  assert.deepEqual(order, ['slow', 'boom']);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].result, 'ok');
  assert.equal(results[1].ok, false);
  assert.equal(results[1].error, 'bad');
});

test('executeToolBatch rejects bad arguments', async () => {
  await assert.rejects(() => executeToolBatch([], null), TypeError);
  await assert.rejects(() => executeToolBatch(null, async () => 1), TypeError);
});

test('appendToolResults appends tool messages without mutating input', () => {
  const base = [{ role: 'user', content: 'x' }];
  const out = appendToolResults(base, [
    { id: '1', name: 'a', ok: true, result: 5 },
    { id: '2', name: 'b', ok: false, error: 'nope' },
  ]);
  assert.equal(base.length, 1);
  assert.equal(out.length, 3);
  assert.equal(out[1].role, 'tool');
  assert.equal(out[1].toolCallId, '1');
  assert.equal(out[1].content, 5);
  assert.deepEqual(out[2].content, { error: 'nope' });
  assert.throws(() => appendToolResults(null, []), TypeError);
  assert.throws(() => appendToolResults([], null), TypeError);
});

/* ------------------------- inbox splice ranges ------------------------ */

test('resolveSpliceRange clamps positions and counts', () => {
  assert.deepEqual(resolveSpliceRange(3, 0, 3), { start: 0, deleteCount: 3 });
  assert.deepEqual(resolveSpliceRange(3, 5, 1), { start: 3, deleteCount: 0 });
  assert.deepEqual(resolveSpliceRange(3, -1, 5), { start: 2, deleteCount: 1 });
  assert.deepEqual(resolveSpliceRange(3, -99, 1), { start: 0, deleteCount: 1 });
  assert.deepEqual(resolveSpliceRange(0, 2, 2), { start: 0, deleteCount: 0 });
});

test('resolveSpliceRange truncates fractional input', () => {
  assert.deepEqual(resolveSpliceRange(4, 1.9, 1.9), { start: 1, deleteCount: 1 });
});

test('resolveSpliceRange rejects non-numeric input', () => {
  assert.throws(() => resolveSpliceRange(-1, 0, 0), RangeError);
  assert.throws(() => resolveSpliceRange(0.5, 0, 0), RangeError);
  assert.throws(() => resolveSpliceRange(2, Number.NaN, 0), TypeError);
  assert.throws(() => resolveSpliceRange(2, 0, 'x'), TypeError);
});

/* ---------------------------- checkpoints ----------------------------- */

test('checkpoint round-trip preserves messages', () => {
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }];
  const raw = serializeCheckpoint('t1', messages);
  assert.deepEqual(restoreCheckpoint('t1', raw), messages);
});

test('restoreCheckpoint returns [] for an absent thread', () => {
  assert.deepEqual(restoreCheckpoint('t1', undefined), []);
  assert.deepEqual(restoreCheckpoint('t1', null), []);
  assert.deepEqual(restoreCheckpoint('t1', ''), []);
});

test('restoreCheckpoint rejects thread mismatch and malformed payloads', () => {
  const raw = serializeCheckpoint('t1', []);
  assert.throws(() => restoreCheckpoint('t2', raw), /mismatch/);
  assert.throws(() => restoreCheckpoint('t1', '{'), SyntaxError);
  assert.throws(() => restoreCheckpoint('t1', '{"threadId":"t1"}'), TypeError);
  assert.throws(() => serializeCheckpoint('', []), TypeError);
  assert.throws(() => serializeCheckpoint('t1', null), TypeError);
});

test('createCheckpointer stores threads independently', () => {
  const cp = createCheckpointer();
  cp.save('a', [{ role: 'user', content: '1' }]);
  cp.save('b', [{ role: 'user', content: '2' }]);
  assert.equal(cp.size(), 2);
  assert.equal(cp.load('a')[0].content, '1');
  assert.equal(cp.load('b')[0].content, '2');
  assert.equal(cp.has('a'), true);
  cp.delete('a');
  assert.equal(cp.has('a'), false);
  assert.deepEqual(cp.load('a'), []);
  assert.equal(cp.size(), 1);
});

/* --------------------------- ReAct turn ------------------------------- */

test('runReActTurn terminates when the model returns no tool calls', async () => {
  const res = await runReActTurn({
    messages: [{ role: 'user', content: 'hi' }],
    systemPrompt: 'S',
    callModel: async () => ({ role: 'assistant', content: 'done', toolCalls: [] }),
    resolveTool: async () => 'unused',
  });
  assert.equal(res.terminated, true);
  assert.equal(res.iterations, 1);
  assert.equal(res.messages.length, 2);
});

test('runReActTurn executes tools then terminates', async () => {
  let step = 0;
  const res = await runReActTurn({
    messages: [{ role: 'user', content: 'log' }],
    systemPrompt: 'S',
    callModel: async () => {
      step += 1;
      if (step === 1) {
        return { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'log', arguments: { v: 1 } }] };
      }
      return { role: 'assistant', content: 'ok', toolCalls: [] };
    },
    resolveTool: async (call) => ({ logged: call.arguments.v }),
  });
  assert.equal(res.terminated, true);
  assert.equal(res.iterations, 2);
  const toolMessage = res.messages.find((message) => message.role === 'tool');
  assert.deepEqual(toolMessage.content, { logged: 1 });
});

test('runReActTurn stops at maxIterations without claiming termination', async () => {
  const res = await runReActTurn({
    messages: [],
    systemPrompt: 'S',
    callModel: async () => ({ role: 'assistant', toolCalls: [{ name: 'loop', arguments: {} }] }),
    resolveTool: async () => 'again',
    maxIterations: 3,
  });
  assert.equal(res.terminated, false);
  assert.equal(res.iterations, 3);
});

test('runReActTurn rejects invalid configuration', async () => {
  const base = { messages: [], systemPrompt: 'S', callModel: async () => ({}), resolveTool: async () => 1 };
  await assert.rejects(() => runReActTurn({ ...base, maxIterations: 0 }), RangeError);
  await assert.rejects(() => runReActTurn({ ...base, maxIterations: 1.5 }), RangeError);
  await assert.rejects(() => runReActTurn({ ...base, callModel: null }), TypeError);
  await assert.rejects(() => runReActTurn({ ...base, resolveTool: null }), TypeError);
  await assert.rejects(() => runReActTurn({ ...base, messages: null }), TypeError);
  await assert.rejects(() => runReActTurn({ ...base, callModel: async () => null }), TypeError);
});

/* ------------------------------ entry -------------------------------- */

test('apply requires an agent registry with setFactory', () => {
  assert.throws(() => apply({}, {}), /setFactory/);
  assert.throws(() => apply({ agents: {} }, {}), /setFactory/);
});

test('apply requires the injected runtime services', () => {
  const agents = { setFactory() {} };
  assert.throws(() => apply({ agents }, {}), /ctx\.sessions is required/);
  assert.throws(
    () => apply({ agents, sessions: { prepare() {}, enter() {}, announce() {} } }, {}),
    /ctx\.llm is required/,
  );
  assert.throws(
    () => apply({
      agents,
      sessions: { prepare() {}, enter() {}, announce() {} },
      llm: { stream() {} },
    }, {}),
    /ctx\.tools is required/,
  );
  assert.throws(
    () => apply({
      agents,
      sessions: { prepare() {}, enter() {}, announce() {} },
      llm: { stream() {} },
      tools: { resolve() {}, execute() {} },
    }, {}),
    /ctx\.systemPrompt is required/,
  );
});

test('apply rejects an out-of-range timezone offset', () => {
  const ctx = {
    agents: { setFactory() {} },
    sessions: { prepare() {}, enter() {}, announce() {} },
    llm: { stream() {} },
    tools: { resolve() {}, execute() {} },
    systemPrompt: { assemble() {} },
    effect() { return () => {}; },
  };
  assert.throws(() => apply(ctx, { timeZoneOffsetMinutes: 900 }), RangeError);
  assert.throws(() => apply(ctx, { timeZoneOffsetMinutes: 1.5 }), RangeError);
});
/* ------------------------------------------------------------------ *
 * runtimeCheck: executed inside a real DSH Profile
 * ------------------------------------------------------------------ */

const textMessage = (text) => ({
  id: globalThis.crypto.randomUUID(),
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
});

/** Bounded idle wait so a broken wake cannot hang the host check. */
function waitIdle(agent, ms = 20000) {
  return Promise.race([
    agent.whenIdle(),
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Agent did not settle within ${ms}ms`)), ms);
      if (typeof timer.unref === 'function') timer.unref();
    }),
  ]);
}

/**
 * Native-profile self check: exercise the real AgentFactory/Agent contract and
 * the host-independent lifecycle paths that need no model adapter.
 *
 * Deliberately avoids the LLM: the profile self check has no model backend, so
 * the checks cover session/registry wiring, durable inbox splices, the empty
 * wake turn, and the honest failure of a turn without a model selection.
 *
 * @param ctx - live host Context with all injected services.
 * @param assert - host assertion function.
 * @param helpers - optional `{entryId, role}` metadata.
 */
export async function runtimeCheck(ctx, assert, helpers = {}) {
  if (helpers !== null && typeof helpers === 'object' && helpers.role !== undefined) {
    assert.equal(helpers.role, 'orchestration', 'Entry role must be orchestration');
  }
  assert.equal(typeof ctx.agents.create, 'function', 'ctx.agents.create must be the real registry API');
  assert.equal(typeof ctx.agents.resume, 'function', 'ctx.agents.resume must be the real registry API');
  assert.equal(typeof ctx.sessions?.create, 'function', 'ctx.sessions must be the real session store');

  const cwd = process.cwd();
  const sessionId = `echo-self-${globalThis.crypto.randomUUID()}`;
  const problems = [];
  const events = [];
  const created = await ctx.agents.create({ sessionId, meta: { cwd } });
  let stop;
  try {
    assert.ok(created && created.agent, 'factory must return an AgentHandle with agent');
    assert.equal(typeof created.dispose, 'function', 'AgentHandle must expose dispose()');
    const agent = created.agent;
    stop = ctx.on('session/event', (session, event) => {
      if (session && session.id === sessionId) events.push(event);
    }, { global: true });

    if (agent.id !== sessionId) problems.push(`agent.id=${JSON.stringify(agent.id)} != ${JSON.stringify(sessionId)}`);
    if (!agent.session || typeof agent.session !== 'object') {
      problems.push('agent.session missing');
    } else {
      if (agent.session.id !== sessionId) problems.push('agent.session.id mismatch');
      if (!agent.session.header || agent.session.header.cwd !== cwd) problems.push('session.header.cwd mismatch');
      if (typeof agent.session.append !== 'function') problems.push('session.append missing');
    }
    for (const field of ['ctx', 'options', 'model', 'inbox']) {
      if (!agent[field] || typeof agent[field] !== 'object') problems.push(`agent.${field} missing`);
    }
    for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
      if (typeof agent[method] !== 'function') problems.push(`agent.${method} must be a function`);
    }
    assert.ok(Array.isArray(agent.inbox.nextTurn) && Array.isArray(agent.inbox.nextStep), 'inbox must expose both pending queues');
    assert.equal(agent.status, 'idle', 'a freshly created agent must be idle');
    assert.equal(agent.model.current(), undefined, 'no model selection is configured for this session');
    if (typeof ctx.agents.get === 'function') {
      const published = ctx.agents.get(sessionId);
      assert.equal(published?.id, sessionId, 'the created Agent must be published in the host registry');
    }

    // Pending input mutations must be durable session events, not private arrays.
    const spliced = () => events.filter((event) => event.type === 'agent/inbox/spliced');
    const injected = textMessage('self check steering');
    agent.inject(injected);
    assert.deepEqual(agent.inbox.nextStep.map((message) => message.id), [injected.id], 'inject must queue step input');
    const insertEvent = spliced().at(-1);
    assert.equal(insertEvent?.data?.target, 'next-step', 'inbox mutations must be recorded as agent/inbox/spliced');
    assert.deepEqual(insertEvent.data.inserted.map((message) => message.id), [injected.id], 'the splice must carry the inserted message');

    assert.equal(agent.inbox.remove(injected.id), true, 'inbox.remove must drop a pending message');
    assert.equal(agent.inbox.nextStep.length, 0, 'the removed message must leave the queue');
    assert.equal(spliced().at(-1)?.data?.removedCount, 1, 'removal must be recorded with removedCount');
    assert.equal(agent.inbox.remove(injected.id), false, 'removing an unknown id must report false');

    const queued = textMessage('self check queued turn');
    const inserted = textMessage('self check inserted turn');
    agent.inbox.append('next-turn', queued);
    assert.equal(agent.inbox.splice('next-turn', -5, 0, [inserted]).length, 0,
      'splice must clamp a negative start instead of removing input');
    assert.deepEqual(agent.inbox.nextTurn.map((message) => message.id), [inserted.id, queued.id],
      'a clamped negative start must insert at the front of the queue');
    assert.throws(() => agent.inbox.append('next-turn', { ...queued }), /already pending/,
      'a duplicate pending message id must be rejected');

    agent.cancel({ kind: 'user' });
    assert.equal(agent.inbox.nextTurn.length + agent.inbox.nextStep.length, 0, 'cancel must clear pending input');
    assert.equal(spliced().at(-1)?.data?.outcome, 'canceled', 'canceling input must record the discarded outcome');
    assert.equal(agent.status, 'idle', 'cancel must converge to idle');

    // A wake whose input is removed still owns a turn boundary, without a model call.
    const beforeWake = events.length;
    const wake = textMessage('self check wake');
    agent.followup(wake);
    assert.equal(agent.inbox.remove(wake.id), true, 'the wake message must be removable before the step');
    await waitIdle(agent);
    const wakeTypes = events.slice(beforeWake).map((event) => event.type);
    assert.ok(wakeTypes.includes('turn/start'), 'a wake must open a real DSH turn');
    assert.ok(wakeTypes.includes('turn/end'), 'a wake must settle a real DSH turn');
    assert.ok(!wakeTypes.includes('step/start'), 'an empty turn must not spend a step');
    assert.ok(!wakeTypes.includes('assistant/message'), 'an empty turn must not fabricate an assistant message');

    // Without a model selection the turn must fail honestly instead of inventing a reply.
    agent.followup(textMessage('self check missing model selection'));
    await waitIdle(agent);
    const failedTurn = events.filter((event) => event.type === 'turn/end').at(-1);
    assert.equal(failedTurn?.data?.reason?.kind, 'error', 'a turn without a model selection must end as an error');
    assert.equal(events.filter((event) => event.type === 'assistant/message').length, 0, 'no assistant message may be fabricated');
    assert.equal(agent.inbox.nextTurn.length + agent.inbox.nextStep.length, 0, 'the failing turn must not restore pending input');
    assert.equal(agent.status, 'idle', 'the agent must return to idle after a failing turn');

    // Maintenance callback runs, and teardown really detaches the Agent.
    let maintained = false;
    await agent.runMaintenance(async () => { maintained = true; });
    assert.equal(maintained, true, 'runMaintenance must execute its callback');
    await created.dispose();
    if (typeof ctx.agents.get === 'function') {
      assert.equal(ctx.agents.get(sessionId), undefined, 'dispose must detach the Agent from the registry');
    }
    // The disposed session must stay readable through the host query service:
    // the loop takes a durable write handle at the first turn and closes it on
    // dispose, so every recorded turn survives in the durable log.
    assert.equal(typeof ctx.sessionQuery?.readSession, 'function',
      'ctx.sessionQuery.readSession must be available to verify durability');
    const stored = await ctx.sessionQuery.readSession(sessionId);
    assert.equal(stored?.session?.id, sessionId, 'the disposed session must stay readable through sessionQuery');
    const liveTurns = events.filter((event) => event.type === 'turn/start').length;
    const storedTurns = stored.events.filter((event) => event.type === 'turn/start').length;
    assert.equal(storedTurns, liveTurns, 'the durable log must contain every turn the live session recorded');
    // A materialized identity stays durably owned, so the release proof is that
    // the registry accepts a new identity and no longer indexes the old one.
    const nextSessionId = `${sessionId}-next`;
    const recreated = await ctx.agents.create({ sessionId: nextSessionId, meta: { cwd } });
    assert.equal(recreated?.agent?.id, nextSessionId, 'a new session id must be creatable after dispose');
    await recreated.dispose();
    await created.dispose();
    assert.deepEqual(problems, [], `AgentFactory host contract problems: ${problems.join('; ')}`);
  } finally {
    if (typeof stop === 'function') stop();
    try { await created.dispose(); } catch { /* teardown is best effort in the check */ }
  }
}
