// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  selectVisibleEvents,
  buildCheckpointView,
  createCheckpointState,
  commitCheckpointState,
  nextCheckpointState,
  renderCheckpointContext
} from './index.mjs';

test('positive', () => {
  const events = [
    { hour: 36, tag: 'past' },
    { hour: 40, tag: 'now' },
    { hour: 44, tag: 'future' }
  ];
  const state = createCheckpointState({
    currentHour: 40,
    events,
    previousSummary: 'previous-summary'
  });
  const view = renderCheckpointContext(state);
  assert.ok(view.includes('previous-summary'));
  assert.ok(view.includes('past'));
  assert.ok(view.includes('now'));
  assert.ok(!view.includes('future'));
  assert.equal(selectVisibleEvents(events, 40).length, 2);
  const committed = commitCheckpointState(state, {
    summary: 'next-summary',
    decision: { synthetic: true, code: 'A' }
  });
  const next = nextCheckpointState(committed, 44);
  const nextView = renderCheckpointContext(next);
  assert.ok(nextView.includes('next-summary'));
  assert.ok(!nextView.includes('previous-summary'));
  assert.ok(nextView.includes('future'));
  assert.equal(next.currentHour, 44);
});

test('negative', () => {
  const state = createCheckpointState({
    currentHour: 40,
    events: [
      { hour: 40, tag: 'visible-now' },
      { hour: 44, tag: 'must-stay-hidden' }
    ],
    previousSummary: 'previous-summary'
  });
  const view = renderCheckpointContext(state);
  assert.ok(!view.includes('must-stay-hidden'));
  assert.throws(() => nextCheckpointState(state, 44), /checkpoint-not-committed/);
  assert.equal(renderCheckpointContext(null), '');
  const committed = commitCheckpointState(state, {
    summary: 'not-yet-visible',
    decision: { synthetic: true }
  });
  const currentView = renderCheckpointContext(committed);
  assert.ok(!currentView.includes('not-yet-visible'));
  assert.ok(currentView.includes('previous-summary'));
  assert.throws(() => nextCheckpointState(committed, 40), /must be greater/);
});

test('invalid inputs', () => {
  assert.throws(() => createCheckpointState({
    currentHour: 40,
    events: [{ hour: '44' }],
    previousSummary: ''
  }));
  assert.throws(() => createCheckpointState({
    currentHour: -1,
    events: [],
    previousSummary: ''
  }));
  const state = createCheckpointState({
    currentHour: 40,
    events: [],
    previousSummary: ''
  });
  assert.throws(() => commitCheckpointState(state, {
    summary: '   ',
    decision: {}
  }));
  assert.throws(() => commitCheckpointState(state, {
    summary: 'ok',
    decision: null
  }));
  assert.equal(name, 'checkpoint-visibility-summary');
  assert.ok(inject.includes('systemPrompt'));
  assert.ok(inject.includes('tools'));
});

function assemblyText(assembled) {
  const parts = [];
  const seen = new Set();
  const visit = (value) => {
    if (typeof value === 'string') {
      parts.push(value);
      return;
    }
    if (value === null || typeof value !== 'object') {
      return;
    }
    if (seen.has(value)) {
      return;
    }
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item);
      }
      return;
    }
    for (const key of Object.keys(value)) {
      visit(value[key]);
    }
  };
  visit(assembled);
  return parts.join('\n');
}

async function invokeTool(ctx, assertApi, toolName, args, id) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((entry) => entry.callId === id);
  assertApi.ok(hit, 'tool result missing: ' + id);
  const item = hit.result;
  assertApi.equal(item.isError, false, item.error?.message);
  return item.value;
}
export async function runtimeCheck(ctx, assert) {
  const uid = globalThis.crypto.randomUUID();
  const toolName = 'checkpoint-visibility-summary-control';
  const past = 'PAST-' + uid;
  const now = 'NOW-' + uid;
  const future = 'FUTR-' + uid;
  const initial = 'INIT-' + uid;
  const rolling = 'ROLL-' + uid;
  const startResult = await invokeTool(ctx, assert, toolName, {
    operation: 'start',
    hour: 40,
    events: [
      { hour: 36, tag: past },
      { hour: 40, tag: now },
      { hour: 44, tag: future }
    ],
    previousSummary: initial
  }, uid + '-start');
  assert.equal(startResult.ok, true, 'start should configure the checkpoint');
  assert.equal(startResult.visibleEventCount, 2, 'future event must not be counted visible');
  const prompt1 = assemblyText(await ctx.systemPrompt.assemble({}));
  assert.ok(prompt1.includes('[checkpoint-visibility-summary]'), 'plugin section missing');
  assert.ok(prompt1.includes('Current hour: 40'));
  assert.ok(prompt1.includes(initial));
  assert.ok(prompt1.includes(past));
  assert.ok(prompt1.includes(now));
  assert.ok(!prompt1.includes(future));
  const decision = { synthetic: true, code: 'DEC-' + uid };
  const commitResult = await invokeTool(ctx, assert, toolName, {
    operation: 'commit',
    summary: rolling,
    decision
  }, uid + '-commit');
  assert.equal(commitResult.ok, true);
  assert.equal(commitResult.nextCheckpointSummary, rolling);
  assert.equal(decision.code, 'DEC-' + uid);
  assert.equal(decision.synthetic, true);
  const prompt2 = assemblyText(await ctx.systemPrompt.assemble({}));
  assert.ok(!prompt2.includes(rolling), 'current context must not expose next summary before next checkpoint');
  const nextResult = await invokeTool(ctx, assert, toolName, {
    operation: 'next',
    hour: 44
  }, uid + '-next');
  assert.equal(nextResult.ok, true);
  const prompt3 = assemblyText(await ctx.systemPrompt.assemble({}));
  assert.ok(prompt3.includes('Current hour: 44'));
  assert.ok(prompt3.includes(rolling));
  assert.ok(!prompt3.includes(initial));
  assert.ok(prompt3.includes(future));
  const rejected = await invokeTool(ctx, assert, toolName, {
    operation: 'next',
    hour: 48
  }, uid + '-reject');
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'checkpoint-not-committed');
}
