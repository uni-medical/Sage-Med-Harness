// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  selectNextSpeaker,
  validatePlan,
  checkPlanAgainstFunctions,
  broadcast,
  createOrchestrator,
  apply,
} from './index.mjs';

const SERVICE = 'protagentsGroupChatService';
const SECTION = 'protagentsGroupChatState';
const ROLES = ['user_proxy', 'planner', 'assistant', 'critic'];

function state(overrides = {}) {
  return {
    hasPlan: false,
    planApproved: false,
    hasExecutionResult: false,
    executionFailed: false,
    hasFinalAnswer: false,
    lastSpeaker: null,
    ...overrides,
  };
}

function sectionText(assembled) {
  const section = (assembled.sections || []).find((candidate) => candidate && candidate.name === SECTION);
  if (!section) return undefined;
  return typeof section.text === 'function' ? String(section.text()) : String(section.text ?? '');
}

function decisionOf(text) {
  const match = /nextSpeaker:\s*(user_proxy|planner|assistant|critic)/.exec(text);
  return match ? match[1] : undefined;
}

function roundOf(text) {
  const match = /round:\s*(\d+)\s*\/\s*(\d+)/.exec(text);
  return match ? Number(match[1]) : undefined;
}

function textBlock(text) {
  return { type: 'text', text };
}

test('exports name and inject', () => {
  assert.equal(name, 'protagents-groupchat-orchestrator');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('selectNextSpeaker follows the documented priority order', () => {
  assert.equal(selectNextSpeaker(state()), 'planner');
  assert.equal(selectNextSpeaker(state({ hasPlan: true })), 'critic');
  assert.equal(selectNextSpeaker(state({ hasPlan: true, planApproved: true })), 'assistant');
  assert.equal(
    selectNextSpeaker(state({ hasPlan: true, planApproved: true, hasExecutionResult: true, executionFailed: true })),
    'critic',
  );
  assert.equal(selectNextSpeaker(state({ hasPlan: true, planApproved: true, hasExecutionResult: true })), 'assistant');
  assert.equal(
    selectNextSpeaker(state({ hasPlan: true, planApproved: true, hasExecutionResult: true, hasFinalAnswer: true })),
    'user_proxy',
  );
});

test('selectNextSpeaker keeps the assistant hand-off after a successful execution', () => {
  assert.equal(
    selectNextSpeaker(
      state({ hasPlan: true, planApproved: true, hasExecutionResult: true, lastSpeaker: 'assistant' }),
    ),
    'assistant',
  );
  assert.equal(
    selectNextSpeaker(
      state({ hasPlan: true, planApproved: true, hasExecutionResult: true, executionFailed: true, lastSpeaker: 'critic' }),
    ),
    'critic',
  );
});

test('selectNextSpeaker avoids handing a planless chat back to the same planner', () => {
  const next = selectNextSpeaker(state({ lastSpeaker: 'planner' }));
  assert.notEqual(next, 'planner');
  assert.ok(ROLES.includes(next));
});

test('selectNextSpeaker rejects invalid input instead of coercing it', () => {
  assert.throws(() => selectNextSpeaker(null), TypeError);
  assert.throws(() => selectNextSpeaker(state({ hasPlan: 'yes' })), TypeError);
  assert.throws(() => selectNextSpeaker(state({ lastSpeaker: 'nobody' })), TypeError);
});

test('validatePlan accepts a well-formed plan', () => {
  const plan = { steps: [{ fn: 'retrieve_content', args: { message: 'PDB ids' } }] };
  assert.deepEqual(validatePlan(plan), { ok: true, errors: [] });
});

test('validatePlan rejects malformed plans', () => {
  assert.equal(validatePlan(null).ok, false);
  assert.equal(validatePlan({}).ok, false);
  assert.equal(validatePlan({ steps: [] }).ok, false);
  assert.equal(validatePlan({ steps: [{ fn: '' }] }).ok, false);
  assert.equal(validatePlan({ steps: [{ fn: 'f', args: [] }] }).ok, false);
});

test('checkPlanAgainstFunctions detects unregistered functions and missing args', () => {
  const functionMap = { retrieve_content: { required: ['message'] } };
  const ok = checkPlanAgainstFunctions({ steps: [{ fn: 'retrieve_content', args: { message: 'x' } }] }, functionMap);
  assert.deepEqual(ok, { ok: true, errors: [] });

  const missingFn = checkPlanAgainstFunctions({ steps: [{ fn: 'unknown_fn' }] }, functionMap);
  assert.equal(missingFn.ok, false);
  assert.match(missingFn.errors[0], /not registered/);

  const missingArg = checkPlanAgainstFunctions({ steps: [{ fn: 'retrieve_content', args: {} }] }, functionMap);
  assert.equal(missingArg.ok, false);
  assert.match(missingArg.errors[0], /missing required argument/);
});

test('broadcast excludes the sender and validates input', () => {
  const out = broadcast(ROLES, 'planner', 'hello');
  assert.equal(out.length, 3);
  assert.ok(out.every((entry) => entry.from === 'planner' && entry.to !== 'planner'));
  assert.throws(() => broadcast([], 'planner', 'x'), TypeError);
  assert.throws(() => broadcast(['planner'], 'critic', 'x'), Error);
  assert.throws(() => broadcast(['planner'], 'planner', ''), TypeError);
});

test('orchestrator runs a full plan/approve/execute/finish cycle', () => {
  const orch = createOrchestrator({ functionMap: { retrieve_content: { required: ['message'] } } });
  assert.equal(orch.nextSpeaker(), 'planner');
  assert.equal(orch.record('planner', 'plan: call retrieve_content').length, 3);
  assert.equal(orch.submitPlan({ steps: [{ fn: 'retrieve_content', args: { message: 'x' } }] }).ok, true);
  assert.equal(orch.nextSpeaker(), 'critic');
  orch.record('critic', 'plan looks good');
  assert.equal(orch.approvePlan().ok, true);
  assert.equal(orch.nextSpeaker(), 'assistant');
  orch.record('assistant', 'executing');
  assert.equal(orch.recordExecution({ ok: true, data: 1 }).executionFailed, false);
  assert.equal(orch.nextSpeaker(), 'assistant');
  orch.record('assistant', 'summary');
  const snap = orch.finish('done');
  assert.equal(snap.done, true);
  assert.equal(snap.stopReason, 'completed');
  assert.equal(orch.nextSpeaker(), null);
  assert.throws(() => orch.record('assistant', 'late'), Error);
});

test('orchestrator records a failure and clears it after a successful retry', () => {
  const orch = createOrchestrator({ functionMap: { retrieve_content: { required: ['message'] } } });
  orch.record('planner', 'PLAN');
  orch.submitPlan({ steps: [{ fn: 'retrieve_content', args: { message: 'x' } }] });
  orch.record('critic', 'review');
  orch.approvePlan();
  orch.record('assistant', 'EXEC');
  assert.equal(orch.recordExecution({ ok: false, error: 'Expecting "," delimiter' }).executionFailed, true);
  assert.equal(orch.current().executionFailed, true);
  assert.equal(orch.nextSpeaker(), 'critic');
  assert.equal(orch.recordExecution({ ok: true, data: 'saved' }).executionFailed, false);
  assert.equal(orch.current().executionFailed, false);
});

test('orchestrator stops at maxRounds', () => {
  const orch = createOrchestrator({ maxRounds: 2 });
  orch.record('planner', 'a');
  orch.record('critic', 'b');
  assert.equal(orch.nextSpeaker(), null);
  assert.equal(orch.current().done, true);
  assert.equal(orch.current().stopReason, 'max-rounds');
});

test('orchestrator rejects unknown speakers and post-done records', () => {
  const orch = createOrchestrator();
  assert.throws(() => orch.record('nobody', 'x'), Error);
  orch.finish('done');
  assert.throws(() => orch.record('planner', 'x'), Error);
});

test('apply is idempotent, publishes the service, and installs one prompt section', () => {
  const provided = {};
  const sections = [];
  const listeners = [];
  const ctx = {
    provide: (key, value) => {
      provided[key] = value;
    },
    reflect: {
      get: (key) => provided[key],
    },
    on: (type, handler) => {
      listeners.push({ type, handler });
      return () => {};
    },
    systemPrompt: {
      section: (section) => sections.push(section),
    },
  };
  const service = apply(ctx, { maxRounds: 3 });
  const again = apply(ctx, { maxRounds: 3 });
  assert.equal(provided[SERVICE], service);
  assert.equal(again, service);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, SECTION);
  assert.equal(listeners.length, 1);
  const text = sections[0].text({});
  assert.match(text, /participants: user_proxy, planner, assistant, critic/);
  assert.match(text, /round: 0 \/ 3/);
  assert.equal(decisionOf(text), 'planner');
  assert.ok(text.includes(service.current().profiles.planner));
});

test('apply ingests real-shaped session events and updates prompt state', () => {
  const provided = {};
  const sections = [];
  const listeners = [];
  const ctx = {
    provide: (key, value) => {
      provided[key] = value;
    },
    reflect: {
      get: (key) => provided[key],
    },
    on: (type, handler) => {
      listeners.push({ type, handler });
      return () => {};
    },
    systemPrompt: {
      section: (section) => sections.push(section),
    },
  };
  const service = apply(ctx, {
    maxRounds: 8,
    functionMap: { retrieve_content: { required: ['message'] } },
  });
  const emit = (type, data) => {
    for (const listener of listeners) listener.handler({ id: 'session-a' }, { type, data });
  };
  const agent = { id: 'session-a' };
  const prompt = () => sections[0].text({ agent });

  emit('user/message', { content: [textBlock('solve the task')], source: { kind: 'user' } });
  let text = prompt();
  assert.equal(decisionOf(text), 'planner');
  assert.match(text, /lastSpeaker: user_proxy/);
  assert.match(text, /executionFailed: false/);

  emit('assistant/message', {
    message: {
      content: [
        textBlock('I will run the first step.'),
        { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{}' },
      ],
    },
  });
  emit('tool/result', {
    callId: 'call-1',
    message: { content: [textBlock('command failed\n[exit code: 3]')], isError: false },
  });
  text = prompt();
  assert.equal(decisionOf(text), 'critic');
  assert.match(text, /executionFailed: true/);
  assert.match(text, /lastSpeaker: planner/);
  assert.ok(roundOf(text) >= 2);
  assert.ok(text.includes(service.current().profiles.critic));

  emit('assistant/message', {
    message: {
      content: [textBlock('Retrying the repaired step.'), { type: 'tool-call', id: 'call-2', name: 'bash', arguments: '{}' }],
    },
  });
  emit('tool/result', {
    callId: 'call-2',
    message: { content: [textBlock('recovered\n[exit code: 0]')], isError: false },
  });
  text = prompt();
  assert.match(text, /executionFailed: false/);
  assert.notEqual(decisionOf(text), 'critic');

  emit('assistant/message', { message: { content: [textBlock('FINAL: repaired.')] } });
  const snap = service.current().current();
  assert.equal(snap.done, true);
  assert.equal(snap.hasFinalAnswer, true);
  assert.equal(snap.executionFailed, false);
  assert.ok(snap.transcriptLength >= 4);
  assert.ok(ROLES.includes(snap.lastSpeaker));
});

export async function runtimeCheck(ctx, assert, meta = {}) {
  assert.ok(ctx, 'ctx is required');
  if (meta && meta.role !== undefined) {
    assert.equal(meta.role, 'orchestration', 'this entry must be checked as an orchestration plugin');
  }

  // The host has already applied the plugin. Read the installed instance; never
  // call apply() again on this context (that would duplicate the service and
  // prompt section and break the host).
  const service = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE) : undefined;
  assert.ok(service, 'installed plugin must publish ' + SERVICE);

  const live = service.current();
  assert.deepEqual([...live.participants].sort(), [...ROLES].sort());
  assert.equal(new Set(ROLES.map((role) => live.profiles[role])).size, 4);
  assert.match(live.profiles.planner, /plan/i);
  assert.match(live.profiles.critic, /double-check|feedback|check/i);
  assert.match(live.profiles.assistant, /execut/i);

  assert.equal(service.selectNextSpeaker(state()), 'planner');
  assert.equal(service.selectNextSpeaker(state({ hasPlan: true })), 'critic');
  assert.equal(service.selectNextSpeaker(state({ hasPlan: true, planApproved: true })), 'assistant');
  assert.notEqual(service.selectNextSpeaker(state({ lastSpeaker: 'planner' })), 'planner');
  assert.throws(() => service.selectNextSpeaker(null), TypeError);

  const orch = service.create({
    maxRounds: 4,
    functionMap: {
      retrieve_content: { required: ['message'] },
      save_to_csv_file: { required: ['data'] },
    },
  });
  assert.equal(orch.nextSpeaker(), 'planner');
  assert.equal(orch.approvePlan().ok, false);
  assert.equal(orch.submitPlan({ steps: [{ fn: 'no_such_function', args: {} }] }).ok, false);
  assert.equal(orch.current().hasPlan, false);
  assert.equal(orch.submitPlan({ steps: [{ fn: 'retrieve_content', args: {} }] }).ok, false);
  assert.equal(orch.submitPlan({ steps: [] }).ok, false);
  assert.equal(orch.submitPlan({ steps: [{ fn: 'retrieve_content', args: { message: 'PDB ids' } }] }).ok, true);
  assert.equal(orch.nextSpeaker(), 'critic');
  assert.equal(orch.current().planApproved, false);
  const envelopes = orch.record('planner', 'PLAN: retrieve_content(message="PDB ids")');
  assert.equal(envelopes.length, 3);
  assert.ok(envelopes.every((entry) => ROLES.includes(entry.to) && entry.to !== 'planner'));
  assert.throws(() => orch.record('outsider', 'x'), Error);
  assert.equal(orch.approvePlan().ok, true);
  assert.equal(orch.nextSpeaker(), 'assistant');
  orch.record('assistant', 'EXEC: retrieve_content');
  assert.equal(orch.recordExecution({ ok: false, error: 'Expecting "," delimiter' }).executionFailed, true);
  assert.equal(orch.current().executionFailed, true);
  assert.equal(orch.nextSpeaker(), 'critic');
  assert.equal(orch.recordExecution({ ok: true, data: 'saved' }).executionFailed, false);
  assert.equal(orch.finish('final answer').done, true);
  assert.equal(orch.current().done, true);
  assert.equal(orch.nextSpeaker(), null);
  assert.throws(() => orch.record('assistant', 'late reply'), Error);

  const limited = service.create({ maxRounds: 1 });
  limited.record('planner', 'PLAN');
  assert.equal(limited.nextSpeaker(), null);
  assert.equal(limited.current().done, true);
  assert.equal(limited.current().stopReason, 'max-rounds');

  const assembled = await ctx.systemPrompt.assemble({});
  const initialText = sectionText(assembled);
  assert.ok(initialText, 'the prompt section must render');
  assert.match(initialText, /participants: user_proxy, planner, assistant, critic/);
  assert.match(initialText, /round:\s*\d+\s*\/\s*\d+/);
  assert.match(initialText, /nextSpeaker:\s*(user_proxy|planner|assistant|critic)/);
  assert.equal(decisionOf(initialText), live.nextSpeaker());
  assert.ok(initialText.includes(live.profiles[decisionOf(initialText)]));

  live.record('planner', 'PLAN: first draft');
  live.submitPlan({ steps: [{ fn: 'retrieve_content', args: { message: 'PDB ids' } }] });
  live.recordExecution({ ok: false, error: 'boom' });
  const changedText = sectionText(await ctx.systemPrompt.assemble({}));
  assert.match(changedText, /executionFailed:\s*true/);
  assert.match(changedText, /lastSpeaker:\s*planner/);
  assert.ok(roundOf(changedText) >= 1);
  assert.equal(decisionOf(changedText), live.nextSpeaker());
  assert.ok(changedText.includes(live.profiles[decisionOf(changedText)]));
}