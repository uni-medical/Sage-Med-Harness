// LOCKED: false
/**
 * Independent acceptance for the PlanningCopilot orchestration entry
 * (Guo et al., Med Phys 2026, DOI 10.1002/mp.70665).
 *
 * Paper control flow: the Evaluator turns structured DVH/plan metrics into a
 * pass/fail report; the Supervisor independently recomputes and cross-checks
 * every value and logical verdict, and the report is only released to the
 * Planner when approved; the Planner chooses exactly one action from a
 * restricted registry (never a free-form action) targeting the unmet goal with
 * an incremental, severity-scaled correction; PlanAct executes it, the metrics
 * are re-collected, and the loop repeats until all goals are met or the
 * iteration cap is reached, returning the full trajectory. The optional
 * Learner only adds prompt addendums and is not required for plan acceptance,
 * so this check does not require it.
 *
 * Integration choice: the paper's mechanism decides the next action, the
 * re-evaluation and the stop condition, so it may not be demoted to an
 * unexecuted service. The entry keeps the native DSH Agent loop and extends it
 * with one prefixed orchestration service plus one model-callable tool; the
 * tool dispatch through the real host tool executor is the evidence that the
 * loop's decisions actually drive DSH execution (tool call events + real bash
 * events + re-collected metric readout from that tool's stdout).
 *
 * Host-behaviour contract pinned by this check:
 *  1. service `planningcopilot.orchestrator` with `run({constraints, actions,
 *     collectMetrics, executeAction, maxIterations, report?})` and `getState()`.
 *  2. `run(...)` must honour a caller-supplied evaluator `report`; a report whose
 *     values/verdicts disagree with the metrics recomputation is
 *     `supervisor-rejected` and no action executes.
 *  3. prompt context `planningcopilot.orchestrator.state` must describe the live
 *     loop state (status, round, unmet goals, chosen action) inside the real
 *     model request.
 *  4. a model-callable tool (`planningcopilot.*`) must drive the loop inside a
 *     real Agent turn: registry actions carry `{id, targets, tool, arguments}`
 *     with `arguments` a plain object; the orchestrator dispatches the chosen
 *     action through `ctx.tools.execute` and reads the re-collected metrics from
 *     that tool's JSON stdout. Tool results must report `status`, `iteration`,
 *     `report`, `history`, `validation` and `dispatched`.
 *  5. the dispatched host call is proven by its real file side effect: the
 *     action command writes a probe file containing the metric readout into the
 *     real session cwd, and the loop can only end `satisfied` when that file was
 *     written and its values came back through the host tool result. A stall
 *     leaves no such file (zero dispatches), which is the negative control.
 *
 * Interface corrections vs. the previous frozen check (basis: current
 * `src/entry-integration-task.ts` runTask contract, which accepts a deterministic
 * response as a plain string or `{tool: nonempty string, arguments: object}` and
 * rejects anything else with "deterministic response N must be a plain string or
 * {tool: nonempty string, arguments: object}"):
 *  - deterministic tool responses pass `arguments` as an object, never a
 *    `JSON.stringify(...)` string (a stringified arguments value is rejected
 *    before the turn starts);
 *  - tool-definition parameters are read as the real JSON Schema object, with
 *    the required names in the top-level `required` array;
 *  - the dispatched host call and its output are read from real session events
 *    (`tool/call` data.callId/name, `tool/result` data.message.toolCallId /
 *    content / isError) instead of inferring execution from model-request text.
 *
 * Pure report/selection helpers are NOT imported from the plugin (the install
 * self-test owns them); every runtime assertion below uses the installed real
 * service, the real prompt assembler, or a real Agent turn.
 */

import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const SERVICE_NAME = 'planningcopilot.orchestrator';
const CONTEXT_NAME = 'planningcopilot.orchestrator.state';
const PLANNING_TOOL = /^planningcopilot[._-]/i;

function escapeRe(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Documented severity of one unmet report item (paper: incremental correction by severity). */
function severityOf(item) {
  if (!item || item.status === 'pass') return 0;
  if (item.status === 'missing') return 1;
  const limit = Math.abs(item.limit) > 0 ? Math.abs(item.limit) : 1;
  const violation = item.direction === 'max' ? item.value - item.limit : item.limit - item.value;
  return Math.max(0, Math.min(1, violation / limit));
}

/** Highest-severity unmet constraint id, recomputed by this check from the displayed numbers. */
function highestSeverityUnmet(report) {
  const unmet = (report.items || []).filter((item) => item.status !== 'pass');
  let best = null;
  for (const item of unmet) {
    const severity = severityOf(item);
    if (!best || severity > best.severity + 1e-12) best = { id: item.id, severity };
  }
  return best;
}

function satisfies(constraint, value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  return constraint.direction === 'max' ? value <= constraint.limit : value >= constraint.limit;
}

function approx(assert, actual, expected, tolerance, message) {
  assert.ok(typeof actual === 'number' && Number.isFinite(actual), `${message} (actual=${String(actual)})`);
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message} (expected≈${expected}, actual=${actual}, tolerance=${tolerance})`,
  );
}

/** Text blocks of one message content (never a recursive dump of the object). */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
      continue;
    }
    if (block.type === 'tool-result' && block.content !== undefined) {
      parts.push(contentText(block.content));
    }
  }
  return parts.filter((part) => part.length > 0).join('\n');
}

/** Model-visible text of one real request: messages[].content text blocks only. */
function messageText(request) {
  const parts = [];
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  for (const message of messages) {
    const text = contentText(message && message.content);
    if (text.length > 0) parts.push(text);
  }
  return parts.join('\n');
}

function countOccurrences(haystack, needle) {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function toolCallEvents(events, name) {
  return (events || []).filter(
    (event) => event && event.type === 'tool/call' && event.data && event.data.name === name,
  );
}

function callIdOf(callEvent) {
  return callEvent && callEvent.data ? callEvent.data.callId : undefined;
}

/** Correlate one tool/result with its tool/call through the real toolCallId. */
function toolResultFor(events, callId) {
  return (events || []).find((event) => {
    if (!event || event.type !== 'tool/result' || !event.data) return false;
    const message = event.data.message;
    const id = message && message.toolCallId !== undefined ? message.toolCallId : event.data.callId;
    return id === callId;
  });
}

function resultText(resultEvent) {
  const data = resultEvent && resultEvent.data;
  if (!data) return '';
  const message = data.message;
  if (message && message.content !== undefined) return contentText(message.content);
  if (data.content !== undefined) return contentText(data.content);
  return '';
}

function isErrorResult(resultEvent) {
  const message = resultEvent && resultEvent.data ? resultEvent.data.message : undefined;
  return Boolean(message && message.isError === true);
}

function lastAssistantText(events) {
  const assistant = (events || []).filter((event) => event && event.type === 'assistant/message');
  const last = assistant[assistant.length - 1];
  const message = last && last.data ? last.data.message : undefined;
  return contentText(message && message.content);
}

/** Deterministic stand-in for PlanAct measurements: one action, one measured metric delta. */
function makePlan(initial, strengths) {
  const metrics = { ...initial };
  const log = [];
  const collectMetrics = async () => ({ ...metrics });
  const executeAction = async (call) => {
    log.push({ id: call.id, target: call.target, stepFraction: call.stepFraction, iteration: call.iteration });
    if (Object.prototype.hasOwnProperty.call(strengths, call.id)) {
      const effect = strengths[call.id];
      if (effect.set) Object.assign(metrics, effect.set);
      if (effect.perFraction && effect.metric) metrics[effect.metric] -= effect.perFraction * call.stepFraction;
    }
    return { metrics: { ...metrics } };
  };
  return { metrics, log, collectMetrics, executeAction };
}

function serviceOf(ctx, assert) {
  let service;
  try {
    service = ctx.reflect.get(SERVICE_NAME);
  } catch (error) {
    service = undefined;
  }
  assert.ok(
    service && typeof service === 'object',
    `the installed plugin must register "${SERVICE_NAME}" in the real DSH service registry`
      + ' (plugin load failure or missing registration)',
  );
  assert.ok(typeof service.run === 'function', `${SERVICE_NAME}.run must be callable`);
  assert.ok(typeof service.getState === 'function', `${SERVICE_NAME}.getState must expose the live loop state`);
  return service;
}

async function stateContexts(ctx) {
  const assembled = await ctx.systemPrompt.assemble({});
  return (assembled.contexts || []).filter((entry) => entry && entry.name === CONTEXT_NAME);
}

async function stateText(ctx, assert) {
  const entries = await stateContexts(ctx);
  assert.equal(entries.length, 1, `exactly one prefixed state context "${CONTEXT_NAME}" must be registered`);
  const text = String(entries[0].text || '');
  assert.ok(text.length > 0, 'the state context must render model-visible text');
  return text;
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'orchestration', 'this entry is an orchestration extension');
  const svc = serviceOf(ctx, assert);

  const beforeEntries = await stateContexts(ctx);
  assert.equal(beforeEntries.length, 1, `exactly one prefixed state context "${CONTEXT_NAME}" must be registered`);
  const beforeText = String(beforeEntries[0].text || '');
  if (svc.getState().runId == null) {
    assert.match(beforeText, /idle/i, 'with no active loop the model-visible state context must say idle');
  }

  // 0. Interface boundary: an empty constraint set is rejected, never silently "satisfied".
  let rejected = null;
  try {
    await svc.run({
      constraints: [],
      actions: [{ id: 'reduce-cord', targets: ['cord-max'] }],
      collectMetrics: async () => ({ cordMax: 60 }),
      executeAction: async () => ({}),
    });
  } catch (error) {
    rejected = error;
  }
  assert.ok(rejected instanceof Error, 'run() must reject an empty constraint registry');

  // 1. Evaluator -> Planner -> PlanAct -> re-evaluate loop: exactly one registry action per round,
  //    highest-severity unmet goal first, severity-scaled step, stop when all goals pass.
  const constraintsA = [
    { id: 'cord-max', metric: 'cordMax', direction: 'max', limit: 45 },
    { id: 'lungs-v20', metric: 'lungsV20', direction: 'max', limit: 37 },
    { id: 'ptv-cover', metric: 'ptvCover', direction: 'min', limit: 95 },
  ];
  const actionsA = [
    { id: 'reduce-cord', targets: ['cord-max'] },
    { id: 'reduce-lungs', targets: ['lungs-v20'] },
  ];
  const planA = makePlan({ cordMax: 63, lungsV20: 40, ptvCover: 96 }, {
    'reduce-cord': { metric: 'cordMax', perFraction: 200 },
    'reduce-lungs': { metric: 'lungsV20', perFraction: 200 },
  });
  const runA = await svc.run({
    constraints: constraintsA,
    actions: actionsA,
    collectMetrics: planA.collectMetrics,
    executeAction: planA.executeAction,
    maxIterations: 80,
  });

  assert.equal(runA.status, 'satisfied', 'a reachable registry action must drive the loop to satisfied');
  assert.equal(runA.report.ok, true, 'the final evaluator report must be satisfied');
  const stateA = svc.getState();
  assert.equal(stateA.status, 'satisfied', 'getState() must expose the finished loop status');
  assert.ok(Array.isArray(stateA.history) && stateA.history.length > 0, 'getState() must keep the full trajectory');
  const lastExecuted = stateA.history.filter((entry) => entry && entry.action).pop();
  assert.equal(
    stateA.lastAction && stateA.lastAction.id,
    lastExecuted && lastExecuted.action.id,
    'getState().lastAction must be the last executed registry action',
  );
  const contextA = await stateText(ctx, assert);
  assert.match(contextA, /satisfied/i, 'state context must report the loop status');
  assert.ok(contextA.includes(String(stateA.lastAction.id)), 'state context must report the chosen action');
  assert.ok(contextA.includes(String(stateA.iteration)), 'state context must report the live round number');

  const entriesA = (runA.history || []).filter((entry) => entry && entry.action);
  assert.ok(entriesA.length > 0, 'the trajectory must record executed actions');
  assert.equal(planA.log.length, entriesA.length, 'one PlanAct execution per recorded planner action');

  let expectedIndex = 0;
  for (const entry of entriesA) {
    const report = entry.report;
    assert.ok(report && Array.isArray(report.items), 'every trajectory round must carry the evaluator report');
    const best = highestSeverityUnmet(report);
    assert.ok(best, 'a planner action must only happen while a goal is unmet');
    assert.equal(entry.action.target, best.id, 'the planner must target the highest-severity unmet goal');
    const actionDef = actionsA.find((candidate) => candidate.id === entry.action.id);
    assert.ok(actionDef, 'the planner may only choose actions from the caller-supplied registry');
    assert.ok(actionDef.targets.includes(entry.action.target), 'the chosen action must address the chosen target');
    const logged = planA.log[expectedIndex];
    assert.equal(logged && logged.id, entry.action.id, 'the executed action must be the planner selection');
    assert.equal(logged && logged.target, entry.action.target, 'the executed target must be the planner selection');
    assert.equal(logged && logged.stepFraction, entry.action.stepFraction, 'the planned step must reach PlanAct');
    expectedIndex += 1;
  }

  // Independent end-state recomputation from the simulator's metrics (not from the plugin report).
  for (const constraint of constraintsA) {
    assert.ok(
      satisfies(constraint, planA.metrics[constraint.metric]),
      `final measured ${constraint.metric}=${planA.metrics[constraint.metric]} must satisfy ${constraint.id}`,
    );
  }

  // 2. Per-round cap, derived from a severity-1 violation, and severity-scaled step sizes.
  const planCap = makePlan({ cordMax: 500 }, { 'reduce-cord': { metric: 'cordMax', perFraction: 200 } });
  const runCap = await svc.run({
    constraints: [{ id: 'cord-max', metric: 'cordMax', direction: 'max', limit: 45 }],
    actions: [{ id: 'reduce-cord', targets: ['cord-max'] }],
    collectMetrics: planCap.collectMetrics,
    executeAction: planCap.executeAction,
    maxIterations: 1,
  });
  assert.equal(runCap.status, 'iteration-limit', 'an ineffective action must stop at the iteration limit');
  assert.equal(planCap.log.length, 1, 'exactly one action must execute within a one-round budget');
  const capStep = (runCap.history[0] || {}).action ? runCap.history[0].action.stepFraction : undefined;
  assert.ok(typeof capStep === 'number' && capStep > 0 && capStep <= 1, 'round cap must be a positive fraction of at most 1');

  const planMild = makePlan({ cordMax: 54 }, { 'reduce-cord': { metric: 'cordMax', perFraction: 200 } });
  const runMild = await svc.run({
    constraints: [{ id: 'cord-max', metric: 'cordMax', direction: 'max', limit: 45 }],
    actions: [{ id: 'reduce-cord', targets: ['cord-max'] }],
    collectMetrics: planMild.collectMetrics,
    executeAction: planMild.executeAction,
    maxIterations: 1,
  });
  assert.equal(planMild.log.length, 1);
  approx(assert, planMild.log[0].stepFraction, 0.2 * capStep, 1e-9, 'step must scale with the 0.2 relative violation');

  const planSevere = makePlan({ cordMax: 63 }, { 'reduce-cord': { metric: 'cordMax', perFraction: 200 } });
  const runSevere = await svc.run({
    constraints: [{ id: 'cord-max', metric: 'cordMax', direction: 'max', limit: 45 }],
    actions: [{ id: 'reduce-cord', targets: ['cord-max'] }],
    collectMetrics: planSevere.collectMetrics,
    executeAction: planSevere.executeAction,
    maxIterations: 1,
  });
  assert.equal(runSevere.status, 'iteration-limit');
  approx(assert, planSevere.log[0].stepFraction, 0.4 * capStep, 1e-9, 'step must scale with the 0.4 relative violation');
  approx(assert, entriesA[0].action.stepFraction, 0.4 * capStep, 1e-9, 'the live loop must use the same severity scaling');

  // 3. Boundary: a missing metric is an unmet goal, not a pass.
  const planMissing = makePlan({ ptvCover: 96 }, { 'reduce-esoph': { set: { esophMean: 30 } } });
  const runMissing = await svc.run({
    constraints: [{ id: 'esoph-dmean', metric: 'esophMean', direction: 'max', limit: 34 }],
    actions: [{ id: 'reduce-esoph', targets: ['esoph-dmean'] }],
    collectMetrics: planMissing.collectMetrics,
    executeAction: planMissing.executeAction,
    maxIterations: 5,
  });
  assert.equal(runMissing.status, 'satisfied', 're-collected metrics must close the loop');
  assert.notEqual(
    runMissing.history[0].report.items[0].status,
    'pass',
    'a metric absent from the plan readout must be reported unmet, never as a pass',
  );
  assert.equal(planMissing.log.length, 1, 'the missing goal must trigger exactly one registry action');
  assert.equal(planMissing.log[0].target, 'esoph-dmean');

  // 4. Negative: no registry action covers the worst unmet goal -> stall, never free-form action.
  const planStall = makePlan({ cordMax: 63, lungsV20: 40 }, {
    'reduce-lungs': { metric: 'lungsV20', perFraction: 200 },
  });
  const runStall = await svc.run({
    constraints: constraintsA,
    actions: [{ id: 'reduce-lungs', targets: ['lungs-v20'] }],
    collectMetrics: planStall.collectMetrics,
    executeAction: planStall.executeAction,
    maxIterations: 5,
  });
  assert.equal(runStall.status, 'stalled', 'an uncovered worst goal must stall the loop instead of inventing an action');
  assert.equal(planStall.log.length, 0, 'no action may execute when the registry cannot address the worst goal');

  // 5. Negative: all goals already met -> no PlanAct execution at all.
  const planDone = makePlan({ cordMax: 40, ptvCover: 96 }, {});
  const runDone = await svc.run({
    constraints: constraintsA.slice(0, 1),
    actions: [{ id: 'reduce-cord', targets: ['cord-max'] }],
    collectMetrics: planDone.collectMetrics,
    executeAction: planDone.executeAction,
  });
  assert.equal(runDone.status, 'satisfied');
  assert.equal(planDone.log.length, 0, 'a satisfied plan must not be acted on');

  // 6. Supervisor gate: a caller-supplied evaluator report must be independently re-checked.
  const gateConstraints = [{ id: 'cord-max', metric: 'cordMax', direction: 'max', limit: 45 }];
  const gateActions = [{ id: 'reduce-cord', targets: ['cord-max'] }];
  const planFaithful = makePlan({ cordMax: 40 }, {});
  const faithfulRun = await svc.run({
    constraints: gateConstraints,
    actions: gateActions,
    collectMetrics: planFaithful.collectMetrics,
    executeAction: planFaithful.executeAction,
  });
  assert.equal(faithfulRun.status, 'satisfied');
  const faithfulReport = JSON.parse(JSON.stringify(faithfulRun.report));

  const tampered = JSON.parse(JSON.stringify(faithfulReport));
  tampered.items[0].value = 41;
  tampered.items[0].status = 'fail';
  tampered.ok = false;
  const planTampered = makePlan({ cordMax: 40 }, {});
  const tamperedRun = await svc.run({
    constraints: gateConstraints,
    actions: gateActions,
    collectMetrics: planTampered.collectMetrics,
    executeAction: planTampered.executeAction,
    report: tampered,
  });
  assert.equal(
    tamperedRun.status,
    'supervisor-rejected',
    'run() must validate a caller-supplied evaluator report and block it: a re-check of the service\'s own '
      + `report is tautological and is not the paper's independent Supervisor gate (actual status: ${tamperedRun.status})`,
  );
  assert.ok(tamperedRun.validation && tamperedRun.validation.approved === false, 'rejection must carry validation.approved=false');
  const issues = (tamperedRun.validation && tamperedRun.validation.issues) || [];
  assert.ok(issues.some((issue) => issue && issue.kind === 'value-mismatch'), 'tampered numerical value must be reported');
  assert.ok(issues.some((issue) => issue && issue.kind === 'status-mismatch'), 'tampered pass/fail verdict must be reported');
  assert.equal(planTampered.log.length, 0, 'a rejected report must never reach the planner or PlanAct');

  const planApproved = makePlan({ cordMax: 40 }, {});
  const approvedRun = await svc.run({
    constraints: gateConstraints,
    actions: gateActions,
    collectMetrics: planApproved.collectMetrics,
    executeAction: planApproved.executeAction,
    report: faithfulReport,
  });
  assert.equal(approvedRun.status, 'satisfied', 'an approved caller-supplied report must be released to the planner');
  assert.ok(approvedRun.validation && approvedRun.validation.approved === true, 'faithful report must be approved');
  assert.equal(planApproved.log.length, 0);

  // 7. The model-visible state context tracks the live loop state (round, unmet goals, chosen action).
  const finalText = await stateText(ctx, assert);
  assert.ok(finalText !== beforeText, 'loop progress must change the model-visible state context');
  assert.match(finalText, new RegExp(`status\\s*[=:]\\s*${escapeRe(svc.getState().status)}`), 'state context must match getState()');
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'orchestration', 'this entry is an orchestration extension');
  assert.ok(typeof runTask === 'function', 'the host must provide runTask for real Agent-turn integration checks');
  const svc = serviceOf(ctx, assert);

  const contextText = async () => {
    const entries = await stateContexts(ctx);
    assert.equal(entries.length, 1, `exactly one prefixed state context "${CONTEXT_NAME}" must be registered`);
    return String(entries[0].text || '');
  };

  const driveSatisfied = async () => {
    const plan = makePlan({ cordMax: 63, ptvCover: 96 }, { 'reduce-cord': { metric: 'cordMax', perFraction: 200 } });
    const result = await svc.run({
      constraints: [
        { id: 'cord-max', metric: 'cordMax', direction: 'max', limit: 45 },
        { id: 'ptv-cover', metric: 'ptvCover', direction: 'min', limit: 95 },
      ],
      actions: [{ id: 'reduce-cord', targets: ['cord-max'] }],
      collectMetrics: plan.collectMetrics,
      executeAction: plan.executeAction,
      maxIterations: 60,
    });
    assert.equal(result.status, 'satisfied', 'real service must converge for the staged task input');
    assert.ok(plan.log.length > 0, 'real service must have executed the registry action');
    return result;
  };

  const driveStalled = async () => {
    const plan = makePlan({ heartMean: 50, cordMax: 40 }, {});
    const result = await svc.run({
      constraints: [
        { id: 'heart-dmean', metric: 'heartMean', direction: 'max', limit: 30 },
        { id: 'cord-max', metric: 'cordMax', direction: 'max', limit: 45 },
      ],
      actions: [{ id: 'reduce-cord', targets: ['cord-max'] }],
      collectMetrics: plan.collectMetrics,
      executeAction: plan.executeAction,
      maxIterations: 3,
    });
    assert.equal(result.status, 'stalled', 'real service must stall when the worst goal is uncovered');
    assert.equal(plan.log.length, 0);
    return result;
  };

  // Phase 1: the loop's live state must reach the model through the real prompt of a real Agent turn.
  let stagedText1 = '';
  const task1 = await runTask({
    prompt: '报告当前计划编排循环的状态。',
    responses: ['已读取编排状态。'],
    before: async () => {
      await driveSatisfied();
      stagedText1 = await contextText();
    },
  });
  const text1 = messageText(task1.requests && task1.requests[0]);
  assert.ok(text1.length > 0, 'the real model request must contain model-visible text');
  assert.ok(stagedText1.includes(svc.getState().status), 'staged loop status must be visible in the registered state context');
  assert.ok(text1.includes(stagedText1), 'the registered loop-state context must appear in the real model request');
  assert.equal(countOccurrences(text1, stagedText1), 1, 'the state context must be injected exactly once per request');

  let stagedText2 = '';
  const task2 = await runTask({
    prompt: '报告当前计划编排循环的状态。',
    responses: ['已读取编排状态。'],
    before: async () => {
      await driveStalled();
      stagedText2 = await contextText();
    },
  });
  const text2 = messageText(task2.requests && task2.requests[0]);
  assert.ok(stagedText2.includes(svc.getState().status), 'stalled loop status must be visible in the registered state context');
  assert.ok(text2.includes(stagedText2), 'the changed loop state must reach the next real model request');
  assert.ok(stagedText1 !== stagedText2, 'different loop outcomes must produce different model-visible state');
  assert.equal(countOccurrences(text2, stagedText2), 1, 'the state context must not be duplicated in one request');

  // Phase 2: the loop's own decisions must drive DSH execution inside real Agent turns.
  let definitions = [];
  const discovery = await runTask({
    prompt: '列出当前可用的计划编排入口。',
    responses: ['已列出。'],
    after: (agent) => {
      definitions = ctx.tools.definitions(agent);
    },
  });
  assert.ok((discovery.requests || []).length >= 1, 'discovery turn must reach the model');
  const candidates = definitions.filter((definition) => definition && PLANNING_TOOL.test(definition.name));
  assert.ok(
    candidates.length > 0,
    'no model-callable planningcopilot tool exists, so the paper\'s evaluate-validate-plan-execute '
      + 'decisions never drive a real DSH turn; the loop is only reachable by hand-invoked service calls',
  );
  const driving = candidates.find((definition) => JSON.stringify(definition.parameters || {}).includes('constraints'))
    || candidates[0];
  const drivingParameters = driving.parameters && typeof driving.parameters === 'object' ? driving.parameters : {};
  const drivingProperties = drivingParameters.properties || {};
  for (const field of ['metrics', 'constraints', 'actions']) {
    assert.ok(drivingProperties[field], `the real tool schema must declare the "${field}" property`);
  }
  assert.ok(
    Array.isArray(drivingParameters.required)
      && ['metrics', 'constraints', 'actions'].every((field) => drivingParameters.required.includes(field)),
    'the real tool schema must list metrics/constraints/actions in the top-level required array',
  );
  const bashDefinition = definitions.find((definition) => definition && definition.name === 'bash');
  assert.ok(
    bashDefinition,
    'the orchestrator action dispatch needs a real host tool; native bash must be model-visible',
  );
  const bashRequired = bashDefinition.parameters && Array.isArray(bashDefinition.parameters.required)
    ? bashDefinition.parameters.required
    : [];
  assert.ok(
    bashRequired.includes('command') && bashRequired.includes('description'),
    'deterministic bash responses must satisfy the real host contract (description and command are required)',
  );

  const satisfiedArgs = {
    metrics: { cordMax: 63, ptvCover: 96 },
    constraints: [
      { id: 'cord-max', metric: 'cordMax', direction: 'max', limit: 45 },
      { id: 'ptv-cover', metric: 'ptvCover', direction: 'min', limit: 95 },
    ],
    actions: [{
      id: 'reduce-cord',
      targets: ['cord-max'],
      tool: 'bash',
      arguments: {
        description: '受限计划动作：记录一次规划参数修正（验收）',
        command: 'echo \'{"cordMax": 42, "ptvCover": 96}\'',
      },
    }],
    maxIterations: 3,
  };
  assert.ok(
    satisfiedArgs.actions[0].arguments && typeof satisfiedArgs.actions[0].arguments === 'object'
      && !Array.isArray(satisfiedArgs.actions[0].arguments),
    'registry actions must carry a plain-object arguments payload, never a stringified one',
  );
  const SATISFIED_FINAL = '编排循环已完成。';
  const SATISFIED_READOUT = '{"cordMax": 42, "ptvCover": 96}';
  const satisfiedProbe = `.planningcopilot-check-satisfied-${randomUUID()}.json`;
  let satisfiedProbePath = '';
  const satisfiedTurn = await runTask({
    prompt: '执行一次受限的计划编排循环，并按注册表执行选中的动作。',
    responses: [
      { tool: driving.name, arguments: satisfiedArgs },
      SATISFIED_FINAL,
    ],
    before: (agent) => {
      const cwd = agent && agent.session && agent.session.header ? agent.session.header.cwd : undefined;
      assert.ok(typeof cwd === 'string' && cwd.length > 0, 'the real Agent session must expose its working directory');
      satisfiedProbePath = join(cwd, satisfiedProbe);
      satisfiedArgs.actions[0].arguments.command =
        `printf '${SATISFIED_READOUT}' > '${satisfiedProbePath}'; cat '${satisfiedProbePath}'`;
    },
  });
  assert.equal(
    (satisfiedTurn.requests || []).length,
    2,
    'the orchestrator tool result must feed exactly one further real model turn',
  );
  const satisfiedCalls = satisfiedTurn.events || [];
  const orchestratorCall = toolCallEvents(satisfiedCalls, driving.name)[0];
  assert.ok(orchestratorCall, 'the model tool call must reach the real orchestrator tool');
  const orchestratorResult = toolResultFor(satisfiedCalls, callIdOf(orchestratorCall));
  assert.ok(orchestratorResult, 'the orchestrator tool must produce a real tool/result event');
  assert.equal(isErrorResult(orchestratorResult), false, 'the orchestrator tool must not fail on the staged loop');
  const orchestratorText = resultText(orchestratorResult);
  assert.match(orchestratorText, /"status": "satisfied"/, 'the loop must terminate satisfied after the dispatched action');
  assert.match(orchestratorText, /"id": "reduce-cord"/, 'the planner must choose the registry action');
  assert.match(orchestratorText, /"tool": "bash"/, 'the chosen action must be executed through the host tool');
  assert.match(orchestratorText, /"dispatched": \[\s*\{/, 'the trajectory must report dispatched host tool calls');
  assert.ok(orchestratorText.includes('42'), 'the re-collected metric value from the action tool result must reach the evaluator');
  assert.ok(satisfiedProbePath.length > 0, 'the satisfied turn must resolve the real session working directory');
  const probeContent = existsSync(satisfiedProbePath) ? readFileSync(satisfiedProbePath, 'utf8') : null;
  try { unlinkSync(satisfiedProbePath); } catch (error) { void error; }
  assert.ok(
    probeContent !== null,
    'the planner-selected action must really execute the host bash command, not merely be described: '
      + 'no probe side effect in the session working directory',
  );
  assert.equal(probeContent, SATISFIED_READOUT, 'the executed bash command must write the metric readout the loop reports');
  const nestedBashCalls = toolCallEvents(satisfiedCalls, 'bash');
  assert.ok(
    nestedBashCalls.length <= 1,
    `the registry action must dispatch at most one host tool call per round (got ${nestedBashCalls.length})`,
  );
  assert.equal(lastAssistantText(satisfiedCalls), SATISFIED_FINAL, 'the turn must settle with the declared final response');
  assert.match(await contextText(), /status=satisfied/, 'the real loop state must be satisfied after the Agent turn');

  const stalledArgs = {
    metrics: { heartMean: 50, cordMax: 40 },
    constraints: [
      { id: 'heart-dmean', metric: 'heartMean', direction: 'max', limit: 30 },
      { id: 'cord-max', metric: 'cordMax', direction: 'max', limit: 45 },
    ],
    actions: [{
      id: 'reduce-cord',
      targets: ['cord-max'],
      tool: 'bash',
      arguments: { description: '受限计划动作：验收占位动作', command: 'echo \'{"cordMax": 40}\'' },
    }],
    maxIterations: 2,
  };
  const STALLED_FINAL = '编排循环已终止。';
  const stalledProbe = `.planningcopilot-check-stalled-${randomUUID()}.json`;
  let stalledProbePath = '';
  const stalledTurn = await runTask({
    prompt: '当动作注册表无法覆盖最严重未满足目标时，执行一次编排循环并报告终止原因。',
    responses: [
      { tool: driving.name, arguments: stalledArgs },
      STALLED_FINAL,
    ],
    before: (agent) => {
      const cwd = agent && agent.session && agent.session.header ? agent.session.header.cwd : undefined;
      assert.ok(typeof cwd === 'string' && cwd.length > 0, 'the real Agent session must expose its working directory');
      stalledProbePath = join(cwd, stalledProbe);
      stalledArgs.actions[0].arguments.command =
        `printf '{"cordMax": 40}' > '${stalledProbePath}'; cat '${stalledProbePath}'`;
    },
  });
  assert.equal((stalledTurn.requests || []).length, 2, 'the stalled orchestrator result must feed exactly one further model turn');
  const stalledCalls = stalledTurn.events || [];
  const stalledOrchestratorCall = toolCallEvents(stalledCalls, driving.name)[0];
  assert.ok(stalledOrchestratorCall, 'the stalled run must still be driven through the real orchestrator tool');
  const stalledResult = toolResultFor(stalledCalls, callIdOf(stalledOrchestratorCall));
  assert.ok(stalledResult, 'the stalled orchestrator run must produce a real tool/result event');
  assert.equal(isErrorResult(stalledResult), false, 'an uncovered goal is a loop outcome, not a tool failure');
  const stalledText = resultText(stalledResult);
  assert.match(stalledText, /"status": "stalled"/, 'an uncovered worst goal must reach the model as a stall');
  assert.match(stalledText, /"dispatched": \[\]/, 'a stall must dispatch zero host tool calls');
  assert.ok(stalledProbePath.length > 0, 'the stalled turn must resolve the real session working directory');
  const stalledSideEffect = existsSync(stalledProbePath);
  try { unlinkSync(stalledProbePath); } catch (error) { void error; }
  assert.equal(stalledSideEffect, false, 'a stall must not execute any host action (no probe side effect)');
  assert.ok(stalledText !== orchestratorText, 'different real loop states must produce different execution reports');
  assert.equal(lastAssistantText(stalledCalls), STALLED_FINAL, 'the stalled turn must settle with the declared final response');
  assert.match(await contextText(), /status=stalled/, 'the real loop state must be stalled after the second Agent turn');
}