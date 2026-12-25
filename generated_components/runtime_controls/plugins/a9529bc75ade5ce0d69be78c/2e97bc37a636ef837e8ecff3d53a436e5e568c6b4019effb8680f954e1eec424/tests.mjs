// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parsePlannerOutput,
  prepareToolRun,
  executeToolRun,
  extractToolResult,
  makeContextFeedback,
  extractPlannerOutputFromEvent
} from './index.mjs';

function makeIds(prefix) {
  let index = 0;
  return () => `${prefix}-${++index}`;
}

test('positive', async () => {
  const triggered = [];
  const written = [];
  const run = {
    id: 'run-positive',
    calls: [
      { id: 'c1', name: 'tool-a', arguments: { value: 1 } },
      { id: 'c2', name: 'tool-b', arguments: { value: 2 } }
    ],
    nextIndex: 0,
    status: 'ready',
    error: null
  };
  const result = await executeToolRun({
    run,
    isEnabled: () => true,
    executeTool: async (batchCalls) => {
      const call = batchCalls[0];
      const args = JSON.parse(call.arguments);
      triggered.push({ name: call.name, args });
      return { results: [{ callId: call.id, result: { isError: false, value: { got: args.value * 10 } } }] };
    },
    writeOutput: async ({ runId, call, output }) => {
      written.push({ runId, name: call.name, output });
    }
  });
  assert.equal(result.ok, true, result.error || '');
  assert.equal(result.status, 'completed');
  assert.equal(result.dispatched, 2);
  assert.equal(result.written, 2);
  assert.deepEqual(triggered, [
    { name: 'tool-a', args: { value: 1 } },
    { name: 'tool-b', args: { value: 2 } }
  ]);
  assert.deepEqual(written.map((item) => item.name), ['tool-a', 'tool-b']);
  assert.deepEqual(written.map((item) => item.output), [{ got: 10 }, { got: 20 }]);
  assert.equal(result.run.nextIndex, 2);
});

test('negative', async () => {
  const triggered = [];
  const written = [];
  const run = {
    id: 'run-negative',
    calls: [
      { id: 'c1', name: 'tool-a', arguments: { value: 1 } },
      { id: 'c2', name: 'tool-b', arguments: { value: 2 } }
    ],
    nextIndex: 0,
    status: 'ready',
    error: null
  };
  const result = await executeToolRun({
    run,
    isEnabled: () => false,
    executeTool: async (batchCalls) => {
      const call = batchCalls[0];
      triggered.push(call.name);
      return { results: [{ callId: call.id, result: { isError: false, value: {} } }] };
    },
    writeOutput: async ({ call }) => {
      written.push(call.name);
    }
  });
  assert.equal(result.ok, true, result.error || '');
  assert.equal(result.status, 'disabled');
  assert.equal(result.dispatched, 0);
  assert.equal(result.written, 0);
  assert.equal(triggered.length, 0);
  assert.equal(written.length, 0);
  assert.equal(result.run.nextIndex, 0);
});

test('parse structured tool calls', () => {
  const single = parsePlannerOutput({ name: 'alpha', arguments: '{"x":1}' });
  assert.equal(single.ok, true);
  assert.deepEqual(single.calls, [{ name: 'alpha', arguments: { x: 1 } }]);
  const sequence = parsePlannerOutput(JSON.stringify({ calls: [{ id: 'a', name: 'alpha', arguments: { x: 1 } }, { tool: 'beta', parameters: { y: 2 } }] }));
  assert.equal(sequence.ok, true);
  assert.deepEqual(sequence.calls, [{ id: 'a', name: 'alpha', arguments: { x: 1 } }, { name: 'beta', arguments: { y: 2 } }]);
  const empty = parsePlannerOutput({ calls: [] });
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.calls, []);
  assert.equal(parsePlannerOutput('not json').ok, false);
  assert.equal(parsePlannerOutput({ arguments: {} }).ok, false);
  assert.equal(parsePlannerOutput([{ name: 'a', arguments: [1] }]).ok, false);
});

test('prepare sequences assigns unique ids and preserves supplied ones', () => {
  const prepared = prepareToolRun([
    { id: 'keep', name: 'a', arguments: {} },
    { id: 'keep', name: 'b', arguments: { n: 1 } },
    { name: 'c', arguments: {} }
  ], makeIds('gen'));
  assert.equal(prepared.ok, true);
  assert.equal(prepared.run.calls[0].id, 'keep');
  assert.equal(prepared.run.calls[1].id, 'gen-1');
  assert.equal(prepared.run.calls[2].id, 'gen-2');
  assert.equal(prepared.run.id, 'gen-3');
  assert.equal(prepared.run.nextIndex, 0);
});

test('extract tool result validates batch shape and errors', () => {
  const ok = extractToolResult({ results: [{ callId: 'c1', result: { isError: false, value: { a: 1 } } }] }, 'c1');
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value, { a: 1 });
  const toolError = extractToolResult({ results: [{ callId: 'c2', result: { isError: true, error: { message: 'boom' } } }] }, 'c2');
  assert.equal(toolError.ok, false);
  assert.equal(toolError.error, 'boom');
  assert.equal(extractToolResult({ results: [] }, 'c1').ok, false);
  assert.equal(extractToolResult(null, 'c1').ok, false);
});

test('sequence stops at tool error without later dispatch or writeback', async () => {
  const triggered = [];
  const written = [];
  const run = {
    id: 'run-error',
    calls: [
      { id: 'c1', name: 'tool-a', arguments: {} },
      { id: 'c2', name: 'tool-b', arguments: {} }
    ],
    nextIndex: 0,
    status: 'ready',
    error: null
  };
  const result = await executeToolRun({
    run,
    isEnabled: () => true,
    executeTool: async (batchCalls) => {
      const call = batchCalls[0];
      triggered.push(call.name);
      if (call.name === 'tool-b') return { results: [{ callId: call.id, result: { isError: true, error: { message: 'stub failure' } } }] };
      return { results: [{ callId: call.id, result: { isError: false, value: { done: 'a' } } }] };
    },
    writeOutput: async ({ call }) => {
      written.push(call.name);
    }
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'error');
  assert.equal(result.error, 'stub failure');
  assert.deepEqual(triggered, ['tool-a', 'tool-b']);
  assert.deepEqual(written, ['tool-a']);
  assert.equal(result.run.nextIndex, 1);
  assert.equal(result.dispatched, 2);
  assert.equal(result.written, 1);
});

test('disable during dispatch prevents writeback and stops sequence', async () => {
  let enabled = true;
  const triggered = [];
  const written = [];
  const run = {
    id: 'run-mid-disable',
    calls: [
      { id: 'c1', name: 'tool-a', arguments: {} },
      { id: 'c2', name: 'tool-b', arguments: {} }
    ],
    nextIndex: 0,
    status: 'ready',
    error: null
  };
  const result = await executeToolRun({
    run,
    isEnabled: () => enabled,
    executeTool: async (batchCalls) => {
      const call = batchCalls[0];
      triggered.push(call.name);
      enabled = false;
      return { results: [{ callId: call.id, result: { isError: false, value: { ok: 1 } } }] };
    },
    writeOutput: async ({ call }) => {
      written.push(call.name);
    }
  });
  assert.equal(result.status, 'stopped');
  assert.deepEqual(triggered, ['tool-a']);
  assert.equal(written.length, 0);
  assert.equal(result.run.nextIndex, 0);
  assert.equal(result.written, 0);
});

test('context feedback carries run, call and output', () => {
  const feedback = makeContextFeedback({ runId: 'r1', call: { id: 'c1', name: 'alpha', arguments: { x: 1 } }, output: { y: 2 } });
  assert.deepEqual(feedback, {
    kind: 'med-tool-orchestration/tool-output',
    plugin: 'med-tool-orchestration-runtime-loop',
    runId: 'r1',
    callId: 'c1',
    tool: 'alpha',
    output: { y: 2 }
  });
});

test('planner output event extraction only reads planner channels', () => {
  const direct = extractPlannerOutputFromEvent({ data: { plannerOutput: '{"name":"a"}' } });
  assert.equal(direct, '{"name":"a"}');
  const assistantText = extractPlannerOutputFromEvent({ data: { message: { role: 'assistant', content: [{ type: 'text', text: '{"name":"a","arguments":{}}' }] } } });
  assert.equal(assistantText, '{"name":"a","arguments":{}}');
  const userText = extractPlannerOutputFromEvent({ data: { message: { role: 'user', content: [{ type: 'text', text: '{"name":"a"}' }] } } });
  assert.equal(userText, undefined);
});

export async function runtimeCheck(ctx, assert) {
  const orchestration = ctx.reflect.get('medToolOrchestration');
  assert.ok(orchestration, 'medToolOrchestration service is not registered');
  const suffix = globalThis.crypto.randomUUID().toLowerCase();
  const toolA = `med-orch-stub-a-${suffix}`;
  const toolB = `med-orch-stub-b-${suffix}`;
  const tag = `med-orch-tag-${suffix}`;
  const triggered = [];
  const disposers = [];
  const sessionIds = [];

  const containsDeep = (value, target, seen = new WeakSet()) => {
    if (typeof value === 'string') return value.includes(target);
    if (!value || typeof value !== 'object') return false;
    if (seen.has(value)) return false;
    seen.add(value);
    for (const key of Object.keys(value)) {
      if (containsDeep(value[key], target, seen)) return true;
    }
    return false;
  };

  const registerStub = (toolName, label) => {
    ctx.tools.register({
      name: toolName,
      description: '合成工具服务桩，仅用于运行控制验收，不接入真实业务系统。',
      parameters: {
        type: 'object',
        properties: {
          step: { type: 'string' },
          tag: { type: 'string' }
        },
        required: ['step', 'tag']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => {
        triggered.push({ label, step: args.step, tag: args.tag });
        return { step: args.step, tag: args.tag, count: triggered.length };
      }
    });
  };

  try {
    registerStub(toolA, 'A');
    registerStub(toolB, 'B');
    const plannnerOutput = JSON.stringify({
      calls: [
        { name: toolA, arguments: { step: 'first', tag } },
        { name: toolB, arguments: { step: 'second', tag } }
      ]
    });
    const createdPositive = await ctx.agents.create({
      sessionId: `med-orch-session-pos-${suffix}`,
      signal: new AbortController().signal
    });
    const agentPositive = createdPositive.agent;
    if (typeof createdPositive.dispose === 'function') disposers.push(createdPositive.dispose);
    const positiveSession = agentPositive.session;
    const positiveId = positiveSession.id;
    sessionIds.push(positiveId);
    const posOn = await orchestration.setEnabled({ session: positiveSession, enabled: true });
    assert.equal(posOn.ok, true, posOn.error || '');
    triggered.length = 0;
    const positive = await orchestration.handlePlannerOutput({
      session: positiveSession,
      agent: agentPositive,
      signal: new AbortController().signal,
      plannerOutput: plannnerOutput
    });
    assert.equal(positive.ok, true, positive.error || '');
    assert.equal(positive.status, 'completed', positive.error || '');
    assert.equal(positive.dispatched, 2);
    assert.equal(positive.written, 2);
    assert.deepEqual(triggered.map((item) => item.label), ['A', 'B']);
    assert.deepEqual(triggered.map((item) => item.step), ['first', 'second']);
    const positiveSnapshot = await ctx.sessionQuery.readSession(positiveId);
    assert.ok(containsDeep(positiveSnapshot, tag), 'enabled control did not write tool output into session context');
    assert.ok(containsDeep(positiveSnapshot, 'med-tool-orchestration/tool-output'), 'tool output context envelope missing');
    const createdNegative = await ctx.agents.create({
      sessionId: `med-orch-session-neg-${suffix}`,
      signal: new AbortController().signal
    });
    const agentNegative = createdNegative.agent;
    if (typeof createdNegative.dispose === 'function') disposers.push(createdNegative.dispose);
    const negativeSession = agentNegative.session;
    const negativeId = negativeSession.id;
    sessionIds.push(negativeId);
    const negOff = await orchestration.setEnabled({ session: negativeSession, enabled: false });
    assert.equal(negOff.ok, true, negOff.error || '');
    triggered.length = 0;
    const negative = await orchestration.handlePlannerOutput({
      session: negativeSession,
      agent: agentNegative,
      signal: new AbortController().signal,
      plannerOutput: plannnerOutput
    });
    assert.equal(negative.ok, true, negative.error || '');
    assert.equal(negative.status, 'disabled');
    assert.equal(negative.dispatched, 0);
    assert.equal(negative.written, 0);
    assert.equal(triggered.length, 0);
    const negativeSnapshot = await ctx.sessionQuery.readSession(negativeId);
    assert.equal(containsDeep(negativeSnapshot, tag), false, 'disabled control wrote tool output into session context');
    assert.equal(containsDeep(negativeSnapshot, 'med-tool-orchestration/tool-output'), false);
  } finally {
    for (const sessionId of sessionIds) {
      try { await orchestration.clearSession({ sessionId }); } catch (error) {}
    }
    for (const dispose of disposers.reverse()) {
      try { await dispose(); } catch (error) {}
    }
  }
}