// LOCKED: false
import test from 'node:test';
import assert from 'node:assert';
import { randomUUID } from 'node:crypto';
import {
  name,
  inject,
  parseStagePlan,
  normaliseTask,
  createPlanState,
  acceptGateReport,
  reduceAtBoundary,
  reduceDispatchFailure,
  buildStagePrompt,
  viewOrchState
} from './index.mjs';

const basePlan = [
  { skill: 'draft', gate: 'number_gate' },
  { skill: 'verify', gate: 'citation_gate' },
  { skill: 'package', gate: 'package_gate' }
];

test('positive', () => {
  const planCheck = parseStagePlan(basePlan);
  assert.equal(planCheck.ok, true);
  const started = createPlanState({ sessionId: 'positive-session', task: 'Prepare manuscript', plan: planCheck.plan });
  const step0 = reduceAtBoundary(started, { maxAutoTurns: 8 });
  assert.equal(step0.action, 'dispatch');
  assert.equal(step0.state.status, 'running');
  assert.equal(step0.state.current, 0);
  assert.equal(step0.state.dispatchCount, 1);
  assert.equal(step0.dispatch.stageIndex, 0);
  assert.equal(step0.dispatch.skill, 'draft');
  const badReport = acceptGateReport(step0.state, { passed: false, gateId: 'number_gate', artifacts: ['manuscript.md'], diagnostic: 'Table 2 count 120 does not match prose 102 (line 44).' });
  assert.equal(badReport.accepted, true);
  const halted = reduceAtBoundary(badReport.state, { maxAutoTurns: 8 });
  assert.equal(halted.action, 'halt');
  assert.equal(halted.state.status, 'halted');
  assert.equal(halted.state.dispatchCount, 1);
  assert.equal(halted.dispatch, null);
  assert.equal(halted.diagnostic.reason, 'gate_failed');
  assert.equal(halted.diagnostic.stageIndex, 0);
  assert.equal(halted.diagnostic.gateId, 'number_gate');
  assert.equal(halted.diagnostic.message, 'Table 2 count 120 does not match prose 102 (line 44).');
  assert.deepStrictEqual(halted.diagnostic.produced, ['manuscript.md']);
  assert.equal(halted.state.lastDecision.stageIndex, 0);
  assert.equal(reduceAtBoundary(halted.state, { maxAutoTurns: 8 }).action, 'none');
  const second = createPlanState({ sessionId: 'positive-pass-session', task: 'Prepare manuscript', plan: planCheck.plan });
  let current = reduceAtBoundary(second, { maxAutoTurns: 8 });
  let report = acceptGateReport(current.state, { passed: true, gateId: 'number_gate', artifacts: ['manuscript.md'] });
  current = reduceAtBoundary(report.state, { maxAutoTurns: 8 });
  assert.equal(current.action, 'dispatch');
  assert.equal(current.dispatch.stageIndex, 1);
  assert.equal(current.state.dispatchCount, 2);
  report = acceptGateReport(current.state, { passed: true, gateId: 'citation_gate', artifacts: ['references.json'] });
  current = reduceAtBoundary(report.state, { maxAutoTurns: 8 });
  assert.equal(current.action, 'dispatch');
  assert.equal(current.state.current, 2);
  assert.equal(current.state.dispatchCount, 3);
  const prompt = buildStagePrompt(current.state);
  assert.ok(prompt.includes('references.json'));
  assert.ok(prompt.includes('manuscript.md'));
  assert.ok(prompt.includes('package_gate'));
  report = acceptGateReport(current.state, { passed: true, gateId: 'package_gate', artifacts: ['submission.zip'] });
  current = reduceAtBoundary(report.state, { maxAutoTurns: 8 });
  assert.equal(current.action, 'complete');
  assert.equal(current.state.status, 'completed');
  assert.equal(current.state.dispatchCount, 3);
  assert.deepStrictEqual(current.state.artifacts, ['manuscript.md', 'references.json', 'submission.zip']);
  assert.equal(reduceAtBoundary(current.state, { maxAutoTurns: 8 }).action, 'none');
});

test('negative', () => {
  const plainDone = [];
  const plainArtifacts = [];
  for (const stage of basePlan) {
    plainDone.push(stage.skill);
    plainArtifacts.push(stage.skill + '.out');
  }
  assert.deepStrictEqual(plainDone, ['draft', 'verify', 'package']);
  assert.deepStrictEqual(plainArtifacts, ['draft.out', 'verify.out', 'package.out']);
  const idle = createPlanState({ sessionId: 'negative-session', task: 'Prepare manuscript', plan: basePlan });
  assert.equal(idle.status, 'planned');
  assert.equal(idle.dispatchCount, 0);
  assert.equal(idle.lastDecision, null);
  assert.equal(idle.lastDiagnostic, null);
  assert.deepStrictEqual(idle.artifacts, []);
});

test('plan parsing', () => {
  const fromString = parseStagePlan(JSON.stringify({ plan: [{ skill: ' draft ', gateId: ' g1 ' }, { skill: 'audit', gate: 'g2' }] }));
  assert.equal(fromString.ok, true);
  assert.deepStrictEqual(fromString.plan, [{ skill: 'draft', gate: 'g1' }, { skill: 'audit', gate: 'g2' }]);
  assert.equal(parseStagePlan('{').ok, false);
  assert.equal(parseStagePlan([]).ok, false);
  assert.equal(parseStagePlan([{ skill: 'draft' }]).ok, false);
  assert.equal(parseStagePlan([{ skill: 'draft', gate: 'g1' }, { gate: 'g2' }]).ok, false);
  assert.equal(normaliseTask('   ').ok, false);
  assert.equal(normaliseTask('  task  ').task, 'task');
});

test('gate preconditions', () => {
  const idle = createPlanState({ sessionId: 'gate-session', task: 'task', plan: [{ skill: 'draft', gate: 'g1' }, { skill: 'verify', gate: 'g2' }] });
  const early = acceptGateReport(idle, { passed: true, gateId: 'g1', artifacts: ['draft.md'] });
  assert.equal(early.accepted, false);
  assert.equal(early.reason, 'stage_not_running');
  assert.equal(early.stateChanged, false);
  const step0 = reduceAtBoundary(idle, { maxAutoTurns: 4 });
  const wrong = acceptGateReport(step0.state, { passed: true, gateId: 'other_gate', artifacts: ['draft.md'] });
  assert.equal(wrong.accepted, false);
  assert.equal(wrong.reason, 'gate_wrong_id');
  assert.equal(wrong.stateChanged, true);
  const wrongBoundary = reduceAtBoundary(wrong.state, { maxAutoTurns: 4 });
  assert.equal(wrongBoundary.action, 'halt');
  assert.equal(wrongBoundary.diagnostic.reason, 'gate_wrong_id');
  const fresh = createPlanState({ sessionId: 'gate-dup-session', task: 'task', plan: [{ skill: 'draft', gate: 'g1' }, { skill: 'verify', gate: 'g2' }] });
  const running = reduceAtBoundary(fresh, { maxAutoTurns: 4 });
  const accepted = acceptGateReport(running.state, { passed: true, gateId: 'g1', artifacts: ['draft.md'] });
  assert.equal(accepted.accepted, true);
  const duplicate = acceptGateReport(accepted.state, { passed: false, gateId: 'g1', artifacts: ['draft.md'], diagnostic: 'late' });
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.reason, 'gate_report_exists');
  assert.equal(duplicate.state.pendingReport.passed, true);
});

test('missing gate and dispatch cap', () => {
  const missingState = createPlanState({ sessionId: 'missing-session', task: 'task', plan: [{ skill: 'draft', gate: 'g1' }, { skill: 'verify', gate: 'g2' }] });
  const running = reduceAtBoundary(missingState, { maxAutoTurns: 4 });
  const missing = reduceAtBoundary(running.state, { maxAutoTurns: 4 });
  assert.equal(missing.action, 'halt');
  assert.equal(missing.diagnostic.reason, 'gate_missing');
  assert.equal(missing.state.dispatchCount, 1);
  const capState = createPlanState({ sessionId: 'cap-session', task: 'task', plan: basePlan });
  let step = reduceAtBoundary(capState, { maxAutoTurns: 2 });
  assert.equal(step.action, 'dispatch');
  let report = acceptGateReport(step.state, { passed: true, gateId: 'number_gate', artifacts: ['manuscript.md'] });
  step = reduceAtBoundary(report.state, { maxAutoTurns: 2 });
  assert.equal(step.action, 'dispatch');
  assert.equal(step.state.dispatchCount, 2);
  report = acceptGateReport(step.state, { passed: true, gateId: 'citation_gate', artifacts: ['references.json'] });
  step = reduceAtBoundary(report.state, { maxAutoTurns: 2 });
  assert.equal(step.action, 'halt');
  assert.equal(step.diagnostic.reason, 'dispatch_limit_reached');
  assert.equal(step.state.dispatchCount, 2);
  assert.equal(step.diagnostic.stageIndex, 2);
  assert.deepStrictEqual(step.state.artifacts, ['manuscript.md', 'references.json']);
});

test('dispatch failure and state view', () => {
  const idle = createPlanState({ sessionId: 'failure-session', task: 'task', plan: [{ skill: 'draft', gate: 'g1' }, { skill: 'package', gate: 'g2' }] });
  const step = reduceAtBoundary(idle, { maxAutoTurns: 4 });
  const failed = reduceDispatchFailure(step.state, 'simulated host error');
  assert.equal(failed.action, 'halt');
  assert.equal(failed.diagnostic.reason, 'dispatch_failed');
  assert.equal(failed.state.status, 'halted');
  assert.equal(step.state.status, 'running');
  const view = viewOrchState(idle);
  assert.equal(view.ok, true);
  assert.equal(view.status, 'planned');
  assert.equal(view.totalStages, 2);
  assert.equal(view.currentStage.skill, 'draft');
  assert.deepStrictEqual(view.artifacts, []);
});

test('module metadata', () => {
  assert.equal(name, 'medsci-stage-orchestrator');
  assert.deepStrictEqual(inject, ['agents', 'loader', 'tools']);
});

function isDataObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hostSignal() {
  const Controller = globalThis.AbortController;
  if (typeof Controller !== 'function') throw new Error('AbortController is not available in the DSH runtime');
  return new Controller().signal;
}

function decodeTextPayload(text) {
  if (typeof text !== 'string') return text;
  const trimmed = text.trim();
  if (!trimmed) return text;
  try {
    return JSON.parse(trimmed);
  } catch (error) {
    return text;
  }
}

function decodeToolResult(raw) {
  let value = raw;
  for (let depth = 0; depth < 5; depth += 1) {
    if (Array.isArray(value)) {
      const parts = [];
      for (const item of value) {
        if (typeof item === 'string') parts.push(item);
        else if (isDataObject(item) && typeof item.text === 'string') parts.push(item.text);
      }
      value = parts.join('');
      continue;
    }
    if (isDataObject(value) && typeof value.content !== 'undefined') {
      if (Array.isArray(value.content) || typeof value.content === 'string') {
        value = value.content;
        continue;
      }
    }
    if (isDataObject(value) && value.type === 'text' && typeof value.text === 'string') {
      value = value.text;
      continue;
    }
    break;
  }
  return decodeTextPayload(value);
}

async function invokeHostTool(ctx, toolName, input, signal) {
  const envelope = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: randomUUID(), name: toolName, arguments: JSON.stringify(input) }],
    signal: signal
  });
  if (!isDataObject(envelope) || !Array.isArray(envelope.results) || envelope.results.length !== 1) {
    throw new Error('ctx.tools.execute returned an unexpected envelope for ' + toolName);
  }
  return decodeToolResult(envelope.results[0] ? envelope.results[0].result : null);
}

export async function runtimeCheck(ctx, assert) {
  const check = (condition, message) => {
    if (typeof assert === 'function') {
      assert(condition, message);
      return;
    }
    if (assert && typeof assert.ok === 'function') {
      assert.ok(condition, message);
      return;
    }
    if (!condition) throw new Error(message);
  };
  const service = ctx.reflect.get('medSciStageOrch');
  check(service && typeof service.begin === 'function' && typeof service.reportGate === 'function' && typeof service.status === 'function', 'medSciStageOrch service is not mounted');
  const signal = hostSignal();
  const token = randomUUID();
  const sessionId = 'medSciStageOrch_runtime_' + token;
  let created = null;
  let agent = null;
  try {
    created = await ctx.agents.create({ sessionId: sessionId, signal: signal });
    agent = created && created.agent ? created.agent : created;
    check(agent && typeof agent.followup === 'function', 'ctx.agents.create did not return an agent with followup');
    const definitions = ctx.tools.definitions(agent);
    check(Array.isArray(definitions), 'ctx.tools.definitions(agent) did not return an array');
    const names = [];
    for (const definition of definitions) {
      if (typeof definition === 'string') names.push(definition);
      else if (definition && typeof definition.name === 'string') names.push(definition.name);
      else if (definition && definition.tool && typeof definition.tool.name === 'string') names.push(definition.tool.name);
      else if (definition && definition.definition && typeof definition.definition.name === 'string') names.push(definition.definition.name);
    }
    const requiredNames = ['medSciStageOrch_plan', 'medSciStageOrch_report', 'medSciStageOrch_status'];
    for (const toolName of requiredNames) check(names.includes(toolName), 'missing registered tool ' + toolName);
    const begin = await service.begin({
      agent: agent,
      task: 'Runtime check manuscript ' + token,
      plan: [
        { skill: 'runtime_draft', gate: 'runtime_number_gate' },
        { skill: 'runtime_package', gate: 'runtime_package_gate' }
      ]
    });
    check(begin && begin.accepted === true && begin.status === 'planned' && begin.totalStages === 2, 'service begin did not register the runtime plan');
    const statusFromTool = await invokeHostTool(ctx, 'medSciStageOrch_status', {}, signal);
    check(statusFromTool && statusFromTool.ok === true && statusFromTool.status === 'planned' && statusFromTool.totalStages === 2 && statusFromTool.currentStage && statusFromTool.currentStage.skill === 'runtime_draft', 'status tool did not expose the real host session plan');
    const duplicate = await invokeHostTool(ctx, 'medSciStageOrch_plan', { task: 'duplicate', plan: [{ skill: 'other', gate: 'other_gate' }] }, signal);
    check(duplicate && duplicate.accepted === false && duplicate.reason === 'active_plan_exists', 'plan tool did not reject an active plan on the same session');
    const premature = await invokeHostTool(ctx, 'medSciStageOrch_report', { passed: true, gateId: 'runtime_number_gate', artifacts: ['runtime-check-artifact.txt'] }, signal);
    check(premature && premature.accepted === false && premature.reason === 'stage_not_running', 'report tool did not reject a gate verdict before the stage started');
    const statusViaAgent = await service.status({ agent: agent });
    check(statusViaAgent && statusViaAgent.ok === true && statusViaAgent.status === 'planned' && statusViaAgent.revision === 0 && statusViaAgent.lastGateReport === null, 'rejected tool calls changed the real session plan state');
    const isolated = await service.status({ sessionId: 'medSciStageOrch_other_' + token });
    check(isolated && isolated.ok === false && isolated.reason === 'no_plan', 'session state leaked into another session id');
    await service.status({ agent: agent });
  } finally {
    let dispose = created && typeof created.dispose === 'function' ? created.dispose : null;
    if (!dispose && agent && typeof agent.dispose === 'function') dispose = agent.dispose.bind(agent);
    if (dispose) {
      try {
        await dispose();
      } catch (error) {}
    }
  }
}
