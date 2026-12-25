// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'medsci-stage-orchestrator';
export const inject = ['agents', 'loader', 'tools'];

const DEFAULT_SESSION_ID = '__medSciStageOrch_default__';
const AUDIT_RECORD = 'plugin:medsci-stage-orchestrator/audit';
const CTRL_CHARS = /[\u0000-\u001f\u007f]/;
const TOOL_PREFIX = 'medSciStageOrch';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function readPositiveInteger(value, fallback) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
}

function errorText(error) {
  return error && typeof error.message === 'string' ? error.message : String(error);
}

function planFailure(message) {
  return { ok: false, reason: 'invalid_plan', message: message };
}

export function parseStagePlan(input) {
  let value = input;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return planFailure('stage plan string must not be empty');
    try {
      value = JSON.parse(text);
    } catch (error) {
      return planFailure('stage plan JSON parse failed: ' + errorText(error));
    }
  }
  if (isObject(value)) {
    if (Array.isArray(value.plan)) value = value.plan;
    else if (Array.isArray(value.chain)) value = value.chain;
    else if (Array.isArray(value.items)) value = value.items;
    else return planFailure('stage plan object must contain a plan or chain array');
  }
  if (!Array.isArray(value)) return planFailure('stage plan must be an array of skill and gate entries');
  if (value.length === 0) return planFailure('stage plan must contain at least one stage');
  const parsed = [];
  for (let index = 0; index < value.length; index += 1) {
    const row = value[index];
    if (!isObject(row)) return planFailure('stage ' + (index + 1) + ' must be an object with skill and gate');
    const rawGate = row.gate !== undefined ? row.gate : row.gateId;
    if (typeof row.skill !== 'string' || !row.skill.trim()) return planFailure('stage ' + (index + 1) + ' needs a non-empty skill string');
    if (typeof rawGate !== 'string' || !rawGate.trim()) return planFailure('stage ' + (index + 1) + ' needs a non-empty gate or gateId string');
    const skill = row.skill.trim();
    const gate = rawGate.trim();
    if (CTRL_CHARS.test(skill) || CTRL_CHARS.test(gate)) return planFailure('stage ' + (index + 1) + ' skill or gate contains control characters');
    parsed.push({ skill: skill, gate: gate });
  }
  return { ok: true, plan: parsed };
}

export function normaliseTask(task) {
  if (typeof task !== 'string') return { ok: false, message: 'task must be a string' };
  const trimmed = task.trim();
  if (!trimmed) return { ok: false, message: 'task must be a non-empty string' };
  return { ok: true, task: trimmed };
}

export function createPlanState(input) {
  const data = isObject(input) ? input : {};
  if (typeof data.sessionId !== 'string' || !data.sessionId.trim()) throw new TypeError('sessionId must be a non-empty string');
  const taskResult = normaliseTask(data.task);
  if (!taskResult.ok) throw new TypeError(taskResult.message);
  const planResult = parseStagePlan(data.plan);
  if (!planResult.ok) throw new TypeError(planResult.message);
  return {
    version: 1,
    sessionId: data.sessionId,
    task: taskResult.task,
    plan: planResult.plan.map((entry) => ({ skill: entry.skill, gate: entry.gate })),
    current: 0,
    status: 'planned',
    revision: 0,
    dispatchCount: 0,
    artifacts: [],
    produced: [],
    pendingReport: null,
    lastReport: null,
    gateIssue: null,
    lastDecision: null,
    lastDiagnostic: null,
    haltReason: null
  };
}

function makeDiagnostic(state, options) {
  const stageIndex = Number.isInteger(options.stageIndex) ? options.stageIndex : state.current;
  const stage = state.plan[stageIndex] || { skill: '', gate: '' };
  const currentArtifacts = Array.isArray(options.currentArtifacts) ? options.currentArtifacts.slice() : [];
  return {
    reason: options.reason,
    message: options.message,
    stageIndex: stageIndex,
    stageNumber: stageIndex + 1,
    totalStages: state.plan.length,
    skill: stage.skill,
    gateId: stage.gate,
    produced: state.artifacts.slice(),
    currentStageArtifacts: currentArtifacts,
    reRunnable: {
      gateId: stage.gate,
      stageIndex: stageIndex,
      stageNumber: stageIndex + 1,
      skill: stage.skill,
      artifacts: currentArtifacts.slice()
    }
  };
}

function haltInternal(state, options) {
  const diagnostic = makeDiagnostic(state, options);
  state.status = 'halted';
  state.haltReason = options.reason;
  state.pendingReport = null;
  state.gateIssue = null;
  state.lastDiagnostic = diagnostic;
  state.lastDecision = {
    action: 'halt',
    reason: options.reason,
    stageIndex: diagnostic.stageIndex,
    stageNumber: diagnostic.stageNumber,
    totalStages: diagnostic.totalStages,
    skill: diagnostic.skill,
    gate: diagnostic.gateId,
    diagnostic: diagnostic
  };
  state.revision += 1;
  return diagnostic;
}

function appendProduced(state, report) {
  const stage = state.plan[state.current];
  state.produced.push({
    stageIndex: state.current,
    stageNumber: state.current + 1,
    skill: stage.skill,
    gate: stage.gate,
    passed: report.passed,
    artifacts: report.artifacts.slice()
  });
  for (const artifact of report.artifacts) {
    if (!state.artifacts.includes(artifact)) state.artifacts.push(artifact);
  }
}

export function acceptGateReport(state, report) {
  if (!isObject(state) || !Array.isArray(state.plan) || state.plan.length === 0) {
    return { state: state, accepted: false, reason: 'invalid_state', message: 'stage orchestration state is invalid', stateChanged: false };
  }
  if (state.status !== 'running') {
    return { state: state, accepted: false, reason: 'stage_not_running', message: 'Gate verdicts are accepted only while a stage is running; current status is ' + state.status + '.', stateChanged: false };
  }
  if (state.pendingReport) {
    return { state: state, accepted: false, reason: 'gate_report_exists', message: 'The current stage already has a pending gate verdict.', stateChanged: false };
  }
  if (!isObject(report)) {
    return { state: state, accepted: false, reason: 'invalid_report', message: 'Gate report must be an object.', stateChanged: false };
  }
  if (typeof report.passed !== 'boolean') {
    return { state: state, accepted: false, reason: 'invalid_report', message: 'Gate report passed must be a boolean.', stateChanged: false };
  }
  const rawGate = report.gateId !== undefined ? report.gateId : report.gate;
  if (typeof rawGate !== 'string' || !rawGate.trim()) {
    return { state: state, accepted: false, reason: 'invalid_report', message: 'Gate report needs a non-empty gateId.', stateChanged: false };
  }
  if (!Array.isArray(report.artifacts)) {
    return { state: state, accepted: false, reason: 'invalid_report', message: 'Gate report needs an artiofacts array; use an empty array when there are no artifacts.', stateChanged: false };
  }
  const art = [];
  for (const rawArtifact of report.artifacts) {
    if (typeof rawArtifact !== 'string' || !rawArtifact.trim()) {
      return { state: state, accepted: false, reason: 'invalid_report', message: 'Every artiofacts entry must be a non-empty string path.', stateChanged: false };
    }
    const artifact = rawArtifact.trim();
    if (!art.includes(artifact)) art.push(artifact);
  }
  let diagnostic = null;
  if (report.diagnostic !== undefined && report.diagnostic !== null) {
    if (typeof report.diagnostic !== 'string') {
      return { state: state, accepted: false, reason: 'invalid_report', message: 'Gate diagnostic must be a string when supplied.', stateChanged: false };
    }
    const diagnosticText = report.diagnostic.trim();
    if (diagnosticText) diagnostic = diagnosticText;
  }
  const stage = state.plan[state.current];
  if (!stage) return { state: state, accepted: false, reason: 'invalid_state', message: 'current stage is missing', stateChanged: false };
  const gateId = rawGate.trim();
  if (gateId !== stage.gate) {
    const next = cloneJson(state);
    next.gateIssue = 'gate_wrong_id';
    next.revision += 1;
    return { state: next, accepted: false, reason: 'gate_wrong_id', message: 'Gate ' + gateId + ' does not match the stage gate ' + stage.gate + ' at stage ' + (state.current + 1) + '.', stateChanged: true };
  }
  const next = cloneJson(state);
  next.pendingReport = {
    stageIndex: next.current,
    stageNumber: next.current + 1,
    skill: stage.skill,
    gate: stage.gate,
    gateId: stage.gate,
    passed: report.passed,
    artifacts: art,
    diagnostic: diagnostic
  };
  next.gateIssue = null;
  next.revision += 1;
  return { state: next, accepted: true, reason: null, message: null, stateChanged: true };
}

export function reduceAtBoundary(state, options) {
  if (!isObject(state) || !Array.isArray(state.plan) || state.plan.length === 0) {
    return { state: state || null, action: 'none', decision: null, diagnostic: null, dispatch: null };
  }
  const s = cloneJson(state);
  const maxAutoTurns = readPositiveInteger(options && options.maxAutoTurns, 64);
  if (s.status === 'planned') {
    const stage = s.plan[s.current];
    if (!stage) return { state: s, action: 'none', decision: s.lastDecision || null, diagnostic: s.lastDiagnostic || null, dispatch: null };
    if (s.dispatchCount >= maxAutoTurns) {
      const diagnostic = haltInternal(s, {
        reason: 'dispatch_limit_reached',
        stageIndex: s.current,
        message: 'Auto-dispatch cap (' + maxAutoTurns + ') reached before stage ' + (s.current + 1) + ' (' + stage.skill + '); pipeline halted.',
        currentArtifacts: []
      });
      return { state: s, action: 'halt', decision: s.lastDecision, diagnostic: diagnostic, dispatch: null };
    }
    s.status = 'running';
    s.dispatchCount += 1;
    s.pendingReport = null;
    s.gateIssue = null;
    s.lastDiagnostic = null;
    const decision = {
      action: 'dispatch',
      reason: 'initial_stage',
      stageIndex: s.current,
      stageNumber: s.current + 1,
      totalStages: s.plan.length,
      skill: stage.skill,
      gate: stage.gate
    };
    s.lastDecision = decision;
    s.revision += 1;
    return { state: s, action: 'dispatch', decision: decision, diagnostic: null, dispatch: { stageIndex: s.current, stageNumber: s.current + 1, skill: stage.skill, gate: stage.gate } };
  }
  if (s.status === 'running') {
    const stage = s.plan[s.current];
    if (!stage) return { state: s, action: 'none', decision: s.lastDecision || null, diagnostic: s.lastDiagnostic || null, dispatch: null };
    const report = s.pendingReport;
    if (!report) {
      const reason = s.gateIssue === 'gate_wrong_id' ? 'gate_wrong_id' : 'gate_missing';
      const message = reason === 'gate_wrong_id'
        ? 'Stage ' + (s.current + 1) + ' (' + stage.skill + ') ended without an accepted verdict for gate ' + stage.gate + '; a mismatched gate report was rejected, so the pipeline halts.'
        : 'Stage ' + (s.current + 1) + ' (' + stage.skill + ') ended without an accepted verdict for gate ' + stage.gate + '; halt-on-failure treats an unreported gate as not passed.';
      const diagnostic = haltInternal(s, { reason: reason, stageIndex: s.current, message: message, currentArtifacts: [] });
      return { state: s, action: 'halt', decision: s.lastDecision, diagnostic: diagnostic, dispatch: null };
    }
    if (report.stageIndex !== s.current || report.gate !== stage.gate || report.gateId !== stage.gate) {
      const currentArtifacts = Array.isArray(report.artifacts) ? report.artifacts.slice() : [];
      const diagnostic = haltInternal(s, {
        reason: 'gate_wrong_id',
        stageIndex: s.current,
        message: 'A pending gate verdict did not match stage ' + (s.current + 1) + ' or gate ' + stage.gate + '; pipeline halted.',
        currentArtifacts: currentArtifacts
      });
      return { state: s, action: 'halt', decision: s.lastDecision, diagnostic: diagnostic, dispatch: null };
    }
    appendProduced(s, report);
    s.lastReport = cloneJson(report);
    s.pendingReport = null;
    s.gateIssue = null;
    if (!report.passed) {
      const message = typeof report.diagnostic === 'string' && report.diagnostic.trim() ? report.diagnostic : 'Gate ' + stage.gate + ' reported failure for stage ' + (s.current + 1) + ' (' + stage.skill + ').';
      const diagnostic = haltInternal(s, { reason: 'gate_failed', stageIndex: s.current, message: message, currentArtifacts: report.artifacts });
      return { state: s, action: 'halt', decision: s.lastDecision, diagnostic: diagnostic, dispatch: null };
    }
    const nextIndex = s.current + 1;
    if (nextIndex >= s.plan.length) {
      s.status = 'completed';
      s.haltReason = null;
      s.lastDiagnostic = null;
      const decision = {
        action: 'complete',
        reason: 'pipeline_completed',
        stageIndex: s.current,
        stageNumber: s.current + 1,
        totalStages: s.plan.length,
        skill: stage.skill,
        gate: stage.gate,
        artifacts: s.artifacts.slice()
      };
      s.lastDecision = decision;
      s.revision += 1;
      return { state: s, action: 'complete', decision: decision, diagnostic: null, dispatch: null };
    }
    s.current = nextIndex;
    if (s.dispatchCount >= maxAutoTurns) {
      const diagnostic = haltInternal(s, {
        reason: 'dispatch_limit_reached',
        stageIndex: nextIndex,
        message: 'Auto-dispatch cap (' + maxAutoTurns + ') reached before stage ' + (nextIndex + 1) + ' (' + s.plan[nextIndex].skill + '); pipeline halted after the preceding stage gate passed.',
        currentArtifacts: []
      });
      return { state: s, action: 'halt', decision: s.lastDecision, diagnostic: diagnostic, dispatch: null };
    }
    const nextStage = s.plan[nextIndex];
    s.status = 'running';
    s.dispatchCount += 1;
    s.pendingReport = null;
    s.gateIssue = null;
    s.lastDiagnostic = null;
    const decision = {
      action: 'dispatch',
      reason: 'gate_passed',
      stageIndex: nextIndex,
      stageNumber: nextIndex + 1,
      totalStages: s.plan.length,
      skill: nextStage.skill,
      gate: nextStage.gate
    };
    s.lastDecision = decision;
    s.revision += 1;
    return { state: s, action: 'dispatch', decision: decision, diagnostic: null, dispatch: { stageIndex: nextIndex, stageNumber: nextIndex + 1, skill: nextStage.skill, gate: nextStage.gate } };
  }
  return { state: s, action: 'none', decision: s.lastDecision || null, diagnostic: s.lastDiagnostic || null, dispatch: null };
}

export function reduceDispatchFailure(state, errorMessage, reason) {
  if (!isObject(state) || !Array.isArray(state.plan) || state.plan.length === 0) {
    return { state: state || null, action: 'none', decision: null, diagnostic: null, dispatch: null };
  }
  const s = cloneJson(state);
  if (s.status !== 'running') return { state: s, action: 'none', decision: s.lastDecision || null, diagnostic: s.lastDiagnostic || null, dispatch: null };
  const stage = s.plan[s.current];
  if (!stage) return { state: s, action: 'none', decision: s.lastDecision || null, diagnostic: s.lastDiagnostic || null, dispatch: null };
  const text = typeof errorMessage === 'string' && errorMessage.trim() ? errorMessage.trim() : 'Host dispatch failed.';
  const finalReason = typeof reason === 'string' && reason.trim() ? reason.trim() : 'dispatch_failed';
  const diagnostic = haltInternal(s, {
    reason: finalReason,
    stageIndex: s.current,
    message: 'Unable to enqueue stage ' + (s.current + 1) + ' (' + stage.skill + ') for gate ' + stage.gate + ': ' + text,
    currentArtifacts: []
  });
  return { state: s, action: 'halt', decision: s.lastDecision, diagnostic: diagnostic, dispatch: null };
}

function haltUnexpected(state, message) {
  const s = cloneJson(state);
  if (!isObject(s) || !Array.isArray(s.plan) || s.plan.length === 0) return s;
  if (s.status !== 'planned' && s.status !== 'running') return s;
  haltInternal(s, {
    reason: 'internal_error',
    stageIndex: s.current,
    message: 'Unexpected orchestrator error: ' + message,
    currentArtifacts: []
  });
  return s;
}

export function buildStagePrompt(state, stageIndex) {
  if (!isObject(state) || !Array.isArray(state.plan)) return '';
  const index = Number.isInteger(stageIndex) ? stageIndex : state.current;
  const stage = state.plan[index];
  if (!stage) return '';
  const artifacts = Array.isArray(state.artifacts) ? state.artifacts : [];
  const lines = [
    'One-stage run of an externally gated skill pipeline coordinated by medsci-stage-orchestrator.',
    'Task (JSON string data): ' + JSON.stringify(typeof state.task === 'string' ? state.task : ''),
    'Stage: ' + (index + 1) + '/' + state.plan.length,
    'Skill to invoke for this stage: ' + stage.skill,
    'Stage-transition gate identifier (external gate provider): ' + stage.gate,
    artifacts.length ? 'Passed upstream artifacts on disk (explicit paths; inspect with host file tools if needed):' : 'Passed upstream artifacts on disk: none'
  ];
  for (const artifact of artifacts) lines.push('- ' + JSON.stringify(artifact));
  lines.push('Produce only this stage outputs as explicit artifacts on disk. Do not run later stages. At the end of this stage the orchestrator consumes the external gate verdict for ' + stage.gate + ' and either dispatches the next stage or halts the whole pipeline on failure.');
  return lines.join('\n');
}

export function viewOrchState(state) {
  if (!isObject(state)) return { ok: false, reason: 'no_plan' };
  const currentRaw = state.plan && state.plan[state.current] ? state.plan[state.current] : null;
  const currentStage = currentRaw ? { index: state.current, number: state.current + 1, skill: currentRaw.skill, gate: currentRaw.gate } : null;
  return {
    ok: true,
    sessionId: state.sessionId,
    status: state.status,
    revision: state.revision,
    currentStageIndex: state.current,
    currentStageNumber: state.current + 1,
    totalStages: state.plan.length,
    currentStage: currentStage,
    plan: state.plan.map((entry) => ({ skill: entry.skill, gate: entry.gate })),
    dispatchCount: state.dispatchCount,
    artifacts: state.artifacts.slice(),
    produced: cloneJson(state.produced),
    pendingGate: state.pendingReport ? cloneJson(state.pendingReport) : null,
    lastGateReport: state.lastReport ? cloneJson(state.lastReport) : null,
    gateIssue: state.gateIssue,
    lastDecision: state.lastDecision ? cloneJson(state.lastDecision) : null,
    lastDiagnostic: state.lastDiagnostic ? cloneJson(state.lastDiagnostic) : null,
    haltReason: state.haltReason
  };
}

export async function apply(ctx, config = {}) {
  if (!ctx.agents || typeof ctx.agents.create !== 'function') throw new Error('medsci-stage-orchestrator requires the Cordis agents service.');
  const maxAutoTurns = readPositiveInteger(config && config.maxAutoTurns, 64);
  const maxPlanStages = readPositiveInteger(config && config.maxPlanStages, 64);
  const states = new Map();
  const agentsBySession = new Map();
  let lastActiveSessionId = null;
  let appendPluginRecord = null;
  try {
    const sessionSdk = await ctx.loader.import('@deepseek-ai/dsh-session');
    if (sessionSdk && typeof sessionSdk.appendPluginRecord === 'function') appendPluginRecord = sessionSdk.appendPluginRecord;
  } catch (error) {
    appendPluginRecord = null;
  }
  const recordAudit = (session, state, decision) => {
    if (typeof appendPluginRecord !== 'function' || !session) return;
    try {
      const currentRaw = state.plan[state.current] || { skill: null, gate: null };
      const payload = {
        plugin: name,
        kind: decision && decision.action ? decision.action : 'unknown',
        revision: state.revision,
        sessionId: state.sessionId,
        status: state.status,
        stageIndex: decision && typeof decision.stageIndex === 'number' ? decision.stageIndex : state.current,
        stageNumber: decision && typeof decision.stageNumber === 'number' ? decision.stageNumber : state.current + 1,
        totalStages: state.plan.length,
        skill: decision && decision.skill ? decision.skill : currentRaw.skill,
        gate: decision && decision.gate ? decision.gate : currentRaw.gate,
        reason: decision && decision.reason ? decision.reason : null,
        dispatchCount: state.dispatchCount,
        artifacts: state.artifacts.slice(),
        haltReason: state.haltReason,
        diagnostic: state.lastDiagnostic ? cloneJson(state.lastDiagnostic) : null
      };
      const maybePromise = appendPluginRecord(session, AUDIT_RECORD, payload);
      if (maybePromise && typeof maybePromise.catch === 'function') maybePromise.catch(() => {});
    } catch (error) {}
  };
  const agentSessionId = (agent) => {
    if (!agent || typeof agent !== 'object') return null;
    if (agent.session && typeof agent.session.id === 'string' && agent.session.id.trim()) return agent.session.id;
    if (typeof agent.id === 'string' && agent.id.trim()) return agent.id;
    return null;
  };
  const resolveTarget = (input) => {
    const data = isObject(input) ? input : {};
    const suppliedAgent = data.agent || null;
    const suppliedSession = data.session || null;
    let sessionId = null;
    if (suppliedAgent) sessionId = agentSessionId(suppliedAgent);
    if (!sessionId && suppliedSession && typeof suppliedSession.id === 'string' && suppliedSession.id.trim()) sessionId = suppliedSession.id;
    if (!sessionId && typeof data.sessionId === 'string' && data.sessionId.trim()) sessionId = data.sessionId.trim();
    const explicitSessionId = typeof data.sessionId === 'string' && data.sessionId.trim().length > 0;
    const hadExplicitContext = Boolean(suppliedAgent || suppliedSession || explicitSessionId);
    let usedFallback = false;
    if (!sessionId) {
      if (hadExplicitContext) return { sessionId: null, agent: suppliedAgent, session: suppliedSession, usedFallback: false };
      usedFallback = true;
      sessionId = lastActiveSessionId || DEFAULT_SESSION_ID;
    }
    const agent = suppliedAgent || agentsBySession.get(sessionId) || null;
    const session = suppliedSession || (agent && agent.session ? agent.session : null);
    if (suppliedAgent) agentsBySession.set(sessionId, suppliedAgent);
    if (!usedFallback && sessionId !== DEFAULT_SESSION_ID && hadExplicitContext) lastActiveSessionId = sessionId;
    return { sessionId: sessionId, agent: agent, session: session, usedFallback: usedFallback };
  };
  const beginPlan = (rawInput) => {
    const input = isObject(rawInput) ? rawInput : {};
    const target = resolveTarget(input);
    if (!target.sessionId) return { accepted: false, reason: 'invalid_session', message: 'No usable agent session is attached to the plan request.' };
    const existing = states.get(target.sessionId);
    if (existing && (existing.status === 'planned' || existing.status === 'running')) {
      return { accepted: false, reason: 'active_plan_exists', message: 'This session already has an active stage plan.', sessionId: target.sessionId };
    }
    const taskResult = normaliseTask(input.task);
    if (!taskResult.ok) return { accepted: false, reason: 'invalid_task', message: taskResult.message, sessionId: target.sessionId };
    const planResult = parseStagePlan(input.plan);
    if (!planResult.ok) return { accepted: false, reason: 'invalid_plan', message: planResult.message, sessionId: target.sessionId };
    if (planResult.plan.length > maxPlanStages) return { accepted: false, reason: 'plan_exceeds_cap', message: 'Stage plan has ' + planResult.plan.length + ' stages; maxPlanStages is ' + maxPlanStages + '.', sessionId: target.sessionId };
    const state = createPlanState({ sessionId: target.sessionId, task: taskResult.task, plan: planResult.plan });
    states.set(target.sessionId, state);
    if (target.agent) agentsBySession.set(target.sessionId, target.agent);
    return { accepted: true, sessionId: target.sessionId, status: state.status, totalStages: state.plan.length, currentStageIndex: 0, currentStageNumber: 1, dispatchLimit: maxAutoTurns };
  };
  const reportPlan = (rawInput, reportInput) => {
    const target = resolveTarget(isObject(rawInput) ? rawInput : {});
    if (!target.sessionId) return { accepted: false, reason: 'invalid_session', message: 'No usable agent session is attached to the gate verdict.' };
    const currentState = states.get(target.sessionId);
    if (!currentState) return { accepted: false, reason: 'no_plan', message: 'No stage plan is registered for this session.', sessionId: target.sessionId };
    const result = acceptGateReport(currentState, reportInput);
    if (!result.accepted) {
      if (result.stateChanged) states.set(target.sessionId, result.state);
      return { accepted: false, reason: result.reason, message: result.message, sessionId: target.sessionId };
    }
    if (target.agent) agentsBySession.set(target.sessionId, target.agent);
    let nextState = result.state;
    let failureOut = null;
    if (nextState.pendingReport && nextState.pendingReport.passed === false) {
      failureOut = reduceAtBoundary(nextState, { maxAutoTurns: maxAutoTurns });
      nextState = failureOut.state;
    }
    states.set(target.sessionId, nextState);
    if (failureOut) {
      if (failureOut.action === 'halt') {
        recordAudit(target.session, nextState, failureOut.decision);
        return {
          accepted: true,
          sessionId: target.sessionId,
          stageIndex: failureOut.diagnostic.stageIndex,
          stageNumber: failureOut.diagnostic.stageNumber,
          gateId: failureOut.diagnostic.gateId,
          passed: false,
          halted: true,
          decision: failureOut.decision,
          diagnostic: failureOut.diagnostic,
          produced: nextState.artifacts.slice()
        };
      }
      return { accepted: true, sessionId: target.sessionId, passed: false, pending: false, decision: failureOut.decision, diagnostic: failureOut.diagnostic };
    }
    const stage = nextState.plan[nextState.current] || { skill: '', gate: '' };
    return {
      accepted: true,
      sessionId: target.sessionId,
      stageIndex: nextState.current,
      stageNumber: nextState.current + 1,
      gateId: stage.gate,
      passed: true,
      pending: true,
      message: 'Gate verdict recorded; the transition hook enforces it at the end of the current stage turn.'
    };
  };
  const statusPlan = (rawInput) => {
    const target = resolveTarget(isObject(rawInput) ? rawInput : {});
    if (!target.sessionId) return { ok: false, reason: 'invalid_session', message: 'No usable agent session is attached to the status request.' };
    const state = states.get(target.sessionId);
    if (!state) return { ok: false, reason: 'no_plan', sessionId: target.sessionId };
    return viewOrchState(state);
  };
  const service = {
    begin(input = {}) { return beginPlan(input); },
    reportGate(context = {}, report) {
      const supplied = isObject(context) ? context : {};
      if (report !== undefined) return reportPlan(supplied, report);
      if (isObject(supplied.report)) return reportPlan(supplied, supplied.report);
      return reportPlan(supplied, supplied);
    },
    status(input = {}) { return statusPlan(input); }
  };
  ctx.provide('medSciStageOrch', service);
  ctx.effect(() => () => {
    states.clear();
    agentsBySession.clear();
    lastActiveSessionId = null;
  });
  ctx.tools.register({
    name: TOOL_PREFIX + '_plan',
    description: '登记有序 skill/阶段链及每阶段 gate 标识（gate 算法由外部提供）；在当前回合结束的 turn/end 边界自动派发首阶段。',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '任务描述' },
        plan: {
          description: '有序阶段计划：数组元素为 {skill, gate}（gateId 可作 gate 别名），或包装对象/JSON 字符串',
          anyOf: [
            { type: 'array', items: { type: 'object', properties: { skill: { type: 'string' }, gate: { type: 'string' }, gateId: { type: 'string' } } } },
            { type: 'object' },
            { type: 'string' }
          ]
        }
      },
      required: ['task', 'plan']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const input = isObject(args) ? args : {};
      if (typeof input.task !== 'string') throw new TypeError('task must be a string');
      if (!Array.isArray(input.plan) && typeof input.plan !== 'string' && !isObject(input.plan)) throw new TypeError('plan must be an array, object or JSON string');
      return beginPlan({ agent: exec ? exec.agent : undefined, task: input.task, plan: input.plan });
    }
  });
  ctx.tools.register({
    name: TOOL_PREFIX + '_report',
    description: '记录当前阶段的外部 gate 判定与显式磁盘产物路径；pass 在回合 turn/end 边界推进下一阶段，fail 立即终止流水线并返回阶段定位诊断与已产生产物列表。',
    parameters: {
      type: 'object',
      properties: {
        passed: { type: 'boolean', description: '外部 gate 是否通过' },
        gateId: { type: 'string', description: '必须等于当前阶段的 gate 标识' },
        artifacts: { type: 'array', items: { type: 'string' }, description: '本阶段显式磁盘产物路径列表（无产物用空数组）' },
        diagnostic: { type: 'string', description: '失败时由外部 gate 提供的具体、可重跑诊断' }
      },
      required: ['passed', 'gateId', 'artifacts']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const input = isObject(args) ? args : {};
      if (typeof input.passed !== 'boolean') throw new TypeError('passed must be a boolean');
      if (typeof input.gateId !== 'string') throw new TypeError('gateId must be a string');
      if (!Array.isArray(input.artifacts)) throw new TypeError('artifacts must be an array of strings');
      for (const artifact of input.artifacts) if (typeof artifact !== 'string') throw new TypeError('Every artifact path must be a string');
      if (input.diagnostic !== undefined && typeof input.diagnostic !== 'string') throw new TypeError('diagnostic must be a string when supplied');
      return reportPlan({ agent: exec ? exec.agent : undefined }, { passed: input.passed, gateId: input.gateId, artifacts: input.artifacts, diagnostic: input.diagnostic });
    }
  });
  ctx.tools.register({
    name: TOOL_PREFIX + '_status',
    description: '查看当前会话的阶段计划、当前阶段、已产生产物、最近 gate 判定、最近决策与终止诊断。',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (_args, exec) => statusPlan({ agent: exec ? exec.agent : undefined })
  });
  ctx.on('agent/created', (payload) => {
    try {
      const agent = payload && payload.agent ? payload.agent : payload;
      const sessionId = agentSessionId(agent);
      if (sessionId) agentsBySession.set(sessionId, agent);
    } catch (error) {}
  }, { global: true });
  const onSessionEvent = (session, event) => {
    const sessionId = session && typeof session.id === 'string' ? session.id : null;
    if (!sessionId) return;
    try {
      if (!event || event.type !== 'turn/end') return;
      const current = states.get(sessionId);
      if (!current || (current.status !== 'planned' && current.status !== 'running')) return;
      const transition = reduceAtBoundary(current, { maxAutoTurns: maxAutoTurns });
      states.set(sessionId, transition.state);
      if (transition.action === 'dispatch') {
        const agent = agentsBySession.get(sessionId) || null;
        if (!agent) {
          const failed = reduceDispatchFailure(transition.state, 'No host agent is attached for this session.', 'agent_unavailable');
          states.set(sessionId, failed.state);
          recordAudit(session, failed.state, failed.decision);
          return;
        }
        const dispatchPrompt = buildStagePrompt(transition.state);
        if (!dispatchPrompt) {
          const failed = reduceDispatchFailure(transition.state, 'Stage prompt could not be built.', 'dispatch_failed');
          states.set(sessionId, failed.state);
          recordAudit(session, failed.state, failed.decision);
          return;
        }
        try {
          agent.followup({
            id: randomUUID(),
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: dispatchPrompt }]
          });
        } catch (error) {
          const failed = reduceDispatchFailure(transition.state, errorText(error), 'dispatch_failed');
          states.set(sessionId, failed.state);
          recordAudit(session, failed.state, failed.decision);
          return;
        }
        recordAudit(session, transition.state, transition.decision);
        return;
      }
      if (transition.action === 'halt' || transition.action === 'complete') {
        recordAudit(session, transition.state, transition.decision);
      }
    } catch (error) {
      try {
        const current = states.get(sessionId);
        if (current && (current.status === 'planned' || current.status === 'running')) {
          const failed = haltUnexpected(current, errorText(error));
          states.set(sessionId, failed);
          recordAudit(session, failed, failed.lastDecision);
        }
      } catch (inner) {}
    }
  };
  ctx.on('session/event', onSessionEvent, { global: true });
}
