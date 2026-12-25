// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PHASE,
  ROUTING_TOOL,
  SCOPED_TOOL,
  normalizeSkills,
  normalizeRequestState,
  createRoutingStore,
  runPreflight,
  selectSkill,
  stageRequest,
  handleSessionEvent,
  resolveToolCall,
  sessionKeyOf,
  resolveSessionKey
} from './index.mjs';

const sampleLibrary = [{
  id: 'skill-a',
  tools: ['tool-a'],
  sequence: ['tool-a'],
  rules: ['rule-a'],
  guard: ['guard-a'],
  match: { taskTags: ['task-a'], modeTags: ['mod-a'] }
}];

const sampleRequest = () => ({ phase: PHASE, taskTags: ['task-a'], modeTags: ['mod-a'] });

test('positive', () => {
  const store = createRoutingStore();
  const out = runPreflight(store, 'session:positive', sampleRequest(), sampleLibrary, true);
  assert.equal(out.selected, true);
  assert.equal(out.skillId, 'skill-a');
  assert.deepEqual(out.allowedTools, ['tool-a']);
  assert.deepEqual(out.sequence, ['tool-a']);
  assert.deepEqual(out.rules, ['rule-a']);
  assert.deepEqual(out.guard, ['guard-a']);
});

test('negative', () => {
  const store = createRoutingStore();
  const out = runPreflight(store, 'session:negative', sampleRequest(), sampleLibrary, false);
  assert.equal(out.selected, false);
  assert.equal(out.reason, 'control-disabled');
  assert.equal(store.selections.has('session:negative'), false);
  const plan = resolveToolCall(store.selections.get('session:negative') ?? null, 'tool-z');
  assert.equal(plan.scoped, false);
  assert.equal(plan.allowed, true);
  assert.equal(plan.run, true);
});
test('preflight-rejects-tool-outside-selected-skill', () => {
  const store = createRoutingStore();
  const out = runPreflight(store, 'session:scope', sampleRequest(), sampleLibrary, true);
  assert.equal(out.selected, true);
  const selection = store.selections.get('session:scope');
  assert.ok(selection);
  const allowed = resolveToolCall(selection, 'tool-a');
  assert.equal(allowed.scoped, true);
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.run, true);
  const denied = resolveToolCall(selection, 'tool-b');
  assert.equal(denied.scoped, true);
  assert.equal(denied.allowed, false);
  assert.equal(denied.run, false);
  assert.equal(denied.reason, 'tool-not-in-selected-skill');
});

test('preflight-clears-selection-on-mismatch-or-missing-features', () => {
  const store = createRoutingStore();
  assert.equal(runPreflight(store, 'session:clear', sampleRequest(), sampleLibrary, true).selected, true);
  assert.equal(store.selections.has('session:clear'), true);
  const mismatch = runPreflight(
    store,
    'session:clear',
    { phase: PHASE, taskTags: ['task-other'], modeTags: ['mod-a'] },
    sampleLibrary,
    true
  );
  assert.equal(mismatch.selected, false);
  assert.equal(mismatch.reason, 'no-skill-match');
  assert.equal(store.selections.has('session:clear'), false);
  const missing = runPreflight(
    store,
    'session:clear',
    { phase: PHASE, taskTags: [], modeTags: [] },
    sampleLibrary,
    true
  );
  assert.equal(missing.selected, false);
  assert.equal(missing.reason, 'missing-request-features');
});

test('session-event-turn-start-consumes-staged-request-and-turn-end-clears', () => {
  const store = createRoutingStore();
  const staged = stageRequest(store, 'session:evt', sampleRequest());
  assert.equal(staged.pending, true);
  const start = handleSessionEvent(store, 'session:evt', { type: 'turn/start' }, sampleLibrary, true);
  assert.equal(start.action, 'preflight');
  assert.equal(start.result.selected, true);
  assert.equal(store.selections.get('session:evt').skillId, 'skill-a');
  const end = handleSessionEvent(store, 'session:evt', { type: 'turn/end' }, sampleLibrary, true);
  assert.equal(end.action, 'reset');
  assert.equal(store.selections.has('session:evt'), false);
  assert.equal(store.pending.has('session:evt'), false);
});

test('request-without-phase-is-rejected', () => {
  let threw = false;
  try {
    normalizeRequestState({});
  } catch (error) {
    threw = true;
  }
  assert.equal(threw, true);
});

export async function runtimeCheck(ctx, assert) {
  const uid = globalThis.crypto.randomUUID();
  const callTool = async (name, args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args ?? {}) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const initial = await callTool(ROUTING_TOOL, { operation: 'inspect' });
  const priorSkills = initial.skills;
  const skillId = 'skill-' + uid;
  const taskTag = 'task-' + uid;
  const modeTag = 'mode-' + uid;
  const ruleText = 'rule-' + uid;
  const guardText = 'guard-' + uid;
  const blockedTool = 'eyeagent-blocked-' + uid;
  const request = { phase: PHASE, taskTags: [taskTag], modeTags: [modeTag] };
  const library = [{
    id: skillId,
    tools: [ROUTING_TOOL],
    sequence: [ROUTING_TOOL],
    rules: [ruleText],
    guard: [guardText],
    match: { taskTags: [taskTag], modeTags: [modeTag] }
  }];

  try {
    const configured = await callTool(ROUTING_TOOL, { operation: 'configure-library', skills: library });
    assert.equal(configured.updated, true);
    assert.deepEqual(configured.skillIds, [skillId]);

    const selected = await callTool(ROUTING_TOOL, { operation: 'preflight', request });
    assert.equal(selected.selected, true);
    assert.equal(selected.skillId, skillId);
    assert.deepEqual(selected.allowedTools, [ROUTING_TOOL]);
    assert.deepEqual(selected.sequence, [ROUTING_TOOL]);
    assert.deepEqual(selected.rules, [ruleText]);
    assert.deepEqual(selected.guard, [guardText]);

    const scopedInspect = await callTool(SCOPED_TOOL, { targetTool: ROUTING_TOOL, arguments: { operation: 'inspect' } });
    assert.equal(scopedInspect.scoped, true);
    assert.equal(scopedInspect.allowed, true);
    assert.equal(scopedInspect.skillId, skillId);
    assert.equal(scopedInspect.result.isError, false, scopedInspect.result.error?.message);
    assert.equal(scopedInspect.result.value.selection.skillId, skillId);

    const blocked = await callTool(SCOPED_TOOL, { targetTool: blockedTool, arguments: {} });
    assert.equal(blocked.scoped, true);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, 'tool-not-in-selected-skill');
    assert.equal(blocked.result, undefined);

    const notStage = await callTool(ROUTING_TOOL, {
      operation: 'preflight',
      request: { phase: 'query-and-modality-interpretation', taskTags: [taskTag], modeTags: [modeTag] }
    });
    assert.equal(notStage.selected, false);
    assert.equal(notStage.reason, 'not-tool-execution-stage');

    const passthrough = await callTool(SCOPED_TOOL, { targetTool: ROUTING_TOOL, arguments: { operation: 'inspect' } });
    assert.equal(passthrough.scoped, false);
    assert.equal(passthrough.allowed, true);
    assert.equal(passthrough.reason, 'no-selection');
    assert.equal(passthrough.result.isError, false, passthrough.result.error?.message);
    assert.equal(passthrough.result.value.selection, null);
    assert.equal(passthrough.result.value.skills.length, 1);
  } finally {
    try {
      await callTool(ROUTING_TOOL, { operation: 'configure-library', skills: priorSkills });
    } catch (error) {
      // best-effort cleanup
    }
  }
}