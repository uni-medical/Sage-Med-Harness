// LOCKED: false
import { test } from 'node:test';
import { withObservation } from './index.mjs';
import assert from 'node:assert/strict';
import { planDispatch, normalizePurpose, parseArguments, metadataFromDefinitions, extractStepFromUserText, stepFromUserText, latestUserTextFromSession, latestUserTextFromMessages } from './index.mjs';

const definitions = [
  { name: 'echo_tool', description: 'Echo purpose', parameters: { type: 'object' } },
  { name: 'unrelated_tool', description: 'Unrelated purpose', parameters: { type: 'object' } },
];

test('pre-step preserves rejected decisions and returns new, attributed observations only on entry', () => {
  const rejected = { kind: 'reject', reason: 'no access' };
  assert.equal(withObservation(rejected,'tool result'), rejected);
  const messages = Object.freeze([{ role: 'user', id: 'original' }]);
  const accepted = Object.freeze({ kind: 'enter', messages });
  const observed = withObservation(accepted,'tool result');
  assert.equal(observed.messages.length, 2);
  assert.equal(observed.messages[0],messages[0]);
  assert.equal(observed.messages[1].content[0].text,'tool result');
  assert.notEqual(observed.messages[1].id,'original');
  assert.equal(observed.messages[1].source.kind,'agent-tool-dispatch');
});

test('positive', () => {
  const plan = planDispatch({ goal: '  echo   purpose ', arguments: { token: 'x' } }, definitions, { switchOn: true });
  assert.equal(plan.enabled, true);
  assert.equal(plan.reason, 'matched');
  assert.equal(plan.matched.length, 1);
  assert.equal(plan.matched[0].name, 'echo_tool');
});

test('negative', () => {
  const plan = planDispatch({ goal: 'echo purpose', arguments: { token: 'x' } }, definitions, { switchOn: false });
  assert.equal(plan.enabled, false);
  assert.equal(plan.reason, 'disabled');
  assert.deepEqual(plan.matched, []);
});

test('matching selects all matching tools in definition order without unmatched tools', () => {
  const local = [
    { name: 'first', description: 'Alpha Purpose' },
    { name: 'second', description: 'Beta Purpose' },
    { name: 'third', description: 'Alpha Purpose' },
  ];
  const plan = planDispatch({ goal: 'alpha purpose' }, local, { switchOn: true });
  assert.deepEqual(plan.matched.map((item) => item.name), ['first', 'third']);
});

test('matching finds a purpose contained in a natural-language goal and ignores unrelated tools', () => {
  const local = [
    { name: 'first', description: 'Alpha Purpose' },
    { name: 'second', description: 'Beta Purpose' },
  ];
  const plan = planDispatch({ goal: 'please run alpha purpose now' }, local, { switchOn: true });
  assert.equal(plan.reason, 'matched');
  assert.deepEqual(plan.matched.map((item) => item.name), ['first']);
});

test('matching reports no_match when no purpose applies', () => {
  const plan = planDispatch({ goal: 'completely different task' }, definitions, { switchOn: true });
  assert.equal(plan.enabled, true);
  assert.equal(plan.reason, 'no_match');
  assert.deepEqual(plan.matched, []);
});

test('own dispatch tools are never selected', () => {
  const plan = planDispatch({ goal: 'same purpose' }, [
    { name: 'agent_tool_dispatch', description: 'same purpose' },
    { name: 'agent_tool_dispatch_control', description: 'same purpose' },
    { name: 'worker', description: 'same purpose' },
  ], { switchOn: true });
  assert.deepEqual(plan.matched.map((item) => item.name), ['worker']);
});

test('parseArguments accepts objects, JSON strings, and absent values', () => {
  assert.deepEqual(parseArguments(undefined), {});
  assert.deepEqual(parseArguments(null), {});
  assert.deepEqual(parseArguments({ a: 1 }), { a: 1 });
  assert.deepEqual(parseArguments(JSON.stringify({ a: 2 })), { a: 2 });
  assert.throws(() => parseArguments(JSON.stringify([])), Error);
  assert.throws(() => parseArguments(3), Error);
  assert.throws(() => parseArguments('{bad'), Error);
});

test('normalizePurpose normalizes case and whitespace', () => {
  assert.equal(normalizePurpose('  A   B '), 'a b');
  assert.throws(() => normalizePurpose(null), Error);
});

test('planDispatch rejects missing or empty goals', () => {
  assert.throws(() => planDispatch({ goal: '' }, definitions, { switchOn: true }), Error);
  assert.throws(() => planDispatch({ goal: 3 }, definitions, { switchOn: true }), Error);
});

test('metadataFromDefinitions reads purpose or description and ignores unnamed tools', () => {
  const metadata = metadataFromDefinitions([
    { name: 'with_purpose', purpose: 'Direct purpose', description: 'Ignored' },
    { name: 'with_description', description: 'Description purpose' },
    { description: 'No name' },
  ]);
  assert.deepEqual(metadata.map((item) => item.name), ['with_purpose', 'with_description']);
  assert.equal(metadata[0].purpose, 'Direct purpose');
  assert.equal(metadata[1].purpose, 'Description purpose');
});

test('extractStepFromUserText only accepts structured goal JSON', () => {
  const step = extractStepFromUserText(JSON.stringify({ goal: 'echo purpose', arguments: { token: 'v' } }));
  assert.equal(step.goal, 'echo purpose');
  assert.deepEqual(step.arguments, { token: 'v' });
  const nested = extractStepFromUserText(JSON.stringify({ step: { goal: 'nested goal', arguments: { a: 1 } } }));
  assert.equal(nested.goal, 'nested goal');
  assert.deepEqual(nested.arguments, { a: 1 });
  assert.equal(extractStepFromUserText('plain goal'), null);
  assert.equal(extractStepFromUserText(JSON.stringify({ arguments: {} })), null);
  assert.equal(extractStepFromUserText('{oops'), null);
});

test('stepFromUserText accepts structured or plain goals and skips observation messages', () => {
  assert.deepEqual(stepFromUserText(JSON.stringify({ goal: 'echo purpose', arguments: { token: 'v' } })), { goal: 'echo purpose', arguments: { token: 'v' } });
  assert.deepEqual(stepFromUserText('  echo purpose  '), { goal: 'echo purpose', arguments: {} });
  assert.equal(stepFromUserText(JSON.stringify({ type: 'agent-tool-observation', observations: [] })), null);
  assert.equal(stepFromUserText('   '), null);
  assert.equal(stepFromUserText(null), null);
});

test('latestUserTextFromSession finds the last user message', () => {
  const snapshot = { events: [
    { type: 'user/message', content: [{ type: 'text', text: 'first' }] },
    { type: 'assistant/message', content: [{ type: 'text', text: 'answer' }] },
    { type: 'user/message', content: [{ type: 'text', text: 'second' }] },
  ] };
  assert.equal(latestUserTextFromSession(snapshot), 'second');
});

test('latestUserTextFromMessages reads the last user message', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'first' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
    { role: 'user', content: [{ type: 'text', text: 'second' }] },
  ];
  assert.equal(latestUserTextFromMessages(messages), 'second');
  assert.equal(latestUserTextFromMessages(null), null);
});

export async function runtimeCheck(ctx, assert) {
  const uid = String(globalThis.crypto.randomUUID());
  const key = uid.replace(/[^a-zA-Z0-9]/g, '_');
  const echoName = 'probe_echo_' + key;
  const otherName = 'probe_other_' + key;
  const echoGoal = 'echo purpose ' + key;
  const otherGoal = 'other purpose ' + key;
  let echoedCalls = 0;
  let otherCalls = 0;
  const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];
  ctx.tools.register({
    name: echoName,
    description: echoGoal,
    parameters: { type: 'object', properties: { token: { type: 'string' } }, required: ['token'] },
    output: { schema: {}, render },
    execute: async (args) => { echoedCalls += 1; return { echoed: args.token, tool: echoName }; }
  });
  ctx.tools.register({
    name: otherName,
    description: otherGoal,
    parameters: { type: 'object', properties: { token: { type: 'string' } }, required: ['token'] },
    output: { schema: {}, render },
    execute: async (args) => { otherCalls += 1; return { echoed: args.token, tool: otherName }; }
  });
  const callTool = async (toolName, toolArgs) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(toolArgs) }], signal: new AbortController().signal });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'missing result for ' + toolName);
    return hit.result;
  };
  let previousSwitch = true;
  try {
    let result = await callTool('agent_tool_dispatch_control', { action: 'status' });
    assert.equal(result.isError, false, result.error?.message);
    assert.ok(result.value, 'control status has no value');
    previousSwitch = result.value.switchOn;
    result = await callTool('agent_tool_dispatch_control', { action: 'enable' });
    assert.equal(result.isError, false, result.error?.message);
    assert.equal(result.value.switchOn, true);
    result = await callTool('agent_tool_dispatch', { step: { goal: '  echo   purpose ' + key, arguments: { token: 'positive-token' } } });
    assert.equal(result.isError, false, result.error?.message);
    assert.ok(result.value, 'dispatch has no value');
    assert.equal(result.value.enabled, true);
    assert.equal(result.value.reason, 'matched');
    assert.equal(result.value.calls.length, 1, JSON.stringify(result.value));
    assert.equal(result.value.calls[0].name, echoName);
    assert.equal(result.value.observations.length, 1);
    const observation = result.value.observations[0];
    assert.equal(observation.found, true);
    assert.equal(observation.result.isError, false, observation.result.error?.message);
    assert.equal(observation.result.value.echoed, 'positive-token');
    assert.equal(echoedCalls, 1);
    assert.equal(otherCalls, 0);
    result = await callTool('agent_tool_dispatch_control', { action: 'disable' });
    assert.equal(result.isError, false, result.error?.message);
    assert.equal(result.value.switchOn, false);
    result = await callTool('agent_tool_dispatch', { step: { goal: 'echo purpose ' + key, arguments: { token: 'negative-token' } } });
    assert.equal(result.isError, false, result.error?.message);
    assert.equal(result.value.enabled, false);
    assert.equal(result.value.reason, 'disabled');
    assert.equal(result.value.calls.length, 0);
    assert.equal(result.value.observations.length, 0);
    assert.equal(echoedCalls, 1);
    assert.equal(otherCalls, 0);
  } finally {
    try { await callTool('agent_tool_dispatch_control', { action: previousSwitch ? 'enable' : 'disable' }); } catch (error) { }
  }
}
