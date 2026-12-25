// LOCKED: false
const SERVICE_NAME = 'macdHumanCollabOrchestrator';
const EVENT_PREFIX = 'macdHumanCollabOrchestrator';
const toolName = 'macd_human_collab_orchestrate';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function noopDecision() {
  return {
    action: 'noop',
    nextRoundTrigger: false,
    diffReportRequired: false,
    diffReportPayload: null,
    stopHandoffEvent: null,
    finalOutput: null,
    reason: 'orchestration-inactive'
  };
}

export function decideNextStep(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid:input');
  if (typeof input.active !== 'boolean') throw new Error('invalid:active');
  if (typeof input.consensState !== 'boolean') throw new Error('invalid:consensState');
  if (!Number.isInteger(input.round) || input.round < 1) throw new Error('invalid:round');
  if (!Number.isInteger(input.maxRounds) || input.maxRounds < 1) throw new Error('invalid:maxRounds');
  if (!isNonEmptyString(input.diagnosisResults)) throw new Error('invalid:diagnosisResults');
  if (input.diffReport !== undefined && input.diffReport !== null && !isNonEmptyString(input.diffReport)) throw new Error('invalid:diffReport');
  if (!input.active) return noopDecision();
  if (input.consensState) {
    if (!isNonEmptyString(input.agreedDiagnosis)) throw new Error('invalid:agreedDiagnosis');
    return {
      action: 'stop-consensus',
      nextRoundTrigger: false,
      diffReportRequired: false,
      diffReportPayload: null,
      stopHandoffEvent: null,
      finalOutput: input.agreedDiagnosis,
      reason: 'consensus-reached'
    };
  }
  if (input.round >= input.maxRounds) {
    const handoff = {
      type: 'macd-human-handoff',
      reason: 'max-rounds-reached-without-consensus',
      round: input.round,
      maxRounds: input.maxRounds,
      finalOpinions: input.diagnosisResults,
      isSystemFinalDiagnosis: false,
      requiresHumanFinalDiagnosis: true
    };
    return {
      action: 'handoff-human',
      nextRoundTrigger: false,
      diffReportRequired: false,
      diffReportPayload: null,
      stopHandoffEvent: handoff,
      finalOutput: null,
      reason: 'max-rounds-reached'
    };
  }
  if (!isNonEmptyString(input.diffReport)) {
    return {
      action: 'need-diff-report',
      nextRoundTrigger: false,
      diffReportRequired: true,
      diffReportPayload: null,
      stopHandoffEvent: null,
      finalOutput: null,
      reason: 'diff-report-required'
    };
  }
  return {
    action: 'next-round',
    nextRoundTrigger: true,
    diffReportRequired: false,
    diffReportPayload: input.diffReport,
    stopHandoffEvent: null,
    finalOutput: null,
    reason: 'diff-report-carried'
  };
}

export function assembleEnrichedContext(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) throw new Error('invalid:context');
  if (!Number.isInteger(context.round) || context.round < 1) throw new Error('invalid:round');
  if (!isNonEmptyString(context.caseText)) throw new Error('invalid:caseText');
  if (!isNonEmptyString(context.selfLearnedKnowledge)) throw new Error('invalid:selfLearnedKnowledge');
  if (!isNonEmptyString(context.conflictingResults)) throw new Error('invalid:conflictingResults');
  if (!isNonEmptyString(context.diffReport)) throw new Error('invalid:diffReport');
  return [
    'MACD discussion round ' + context.round + '.',
    'Case:',
    context.caseText,
    'Self-learned knowledge:',
    context.selfLearnedKnowledge,
    'Anonymized diagnostic outputs from previous round (agent identities removed):',
    context.conflictingResults,
    'Objective difference report:',
    context.diffReport
  ].join('\n');
}

export const name = 'macd-human-collab-orchestration';
export const inject = ['tools'];

export function apply(ctx, config = {}) {
  const serviceActive = config?.active !== false;
  const confMaxRounds = config?.maxRounds;
  const workflows = new Map();

  const blocked = (reason) => ({ ok: false, blocked: true, reason });

  const begin = async (args) => {
    if (!serviceActive) return { ok: true, ...noopDecision() };
    if (!args || typeof args !== 'object' || Array.isArray(args)) return blocked('invalid:args');
    const sessionId = args.sessionId;
    if (!isNonEmptyString(sessionId)) return blocked('missing_input:sessionId');
    if (workflows.has(sessionId)) return blocked('workflow-exists');
    if (!isNonEmptyString(args.caseText)) return blocked('missing_input:caseText');
    if (!isNonEmptyString(args.selfLearnedKnowledge)) return blocked('missing_input:selfLearnedKnowledge');
    const maxRounds = args.maxRounds === undefined || args.maxRounds === null ? confMaxRounds : args.maxRounds;
    if (maxRounds === undefined || maxRounds === null) return blocked('missing_config:maxRounds');
    if (!Number.isInteger(maxRounds) || maxRounds < 1) return blocked('invalid_config:maxRounds');
    const state = {
      sessionId,
      caseText: args.caseText,
      selfLearnedKnowledge: args.selfLearnedKnowledge,
      maxRounds,
      round: 1,
      status: 'awaiting-round-outcome',
      pending: null,
      lastDiffReport: null
    };
    workflows.set(sessionId, state);
    const roundRequest = {
      sessionId,
      round: 1,
      maxRounds,
      caseText: state.caseText,
      selfLearnedKnowledge: state.selfLearnedKnowledge
    };
    ctx.emit(EVENT_PREFIX + '/round-request', roundRequest);
    return {
      ok: true,
      action: 'started',
      nextRoundTrigger: false,
      diffReportRequired: false,
      diffReportPayload: null,
      stopHandoffEvent: null,
      finalOutput: null,
      round: 1,
      maxRounds,
      reason: 'workflow-started',
      roundRequest
    };
  };

  const advanc = async (args) => {
    if (!serviceActive) return { ok: true, ...noopDecision() };
    if (!args || typeof args !== 'object' || Array.isArray(args)) return blocked('invalid:args');
    const sessionId = args.sessionId;
    if (!isNonEmptyString(sessionId)) return blocked('missing_input:sessionId');
    const state = workflows.get(sessionId);
    if (!state) return blocked('no-active-workflow');
    if (args.round !== undefined && args.round !== state.round) return blocked('round-not-current');
    let consensState;
    if (state.status === 'awaiting-diff-report') {
      if (args.round === undefined) return blocked('missing_input:round');
      if (args.consensState !== undefined && typeof args.consensState !== 'boolean') return blocked('invalid:consensState');
      consensState = args.consensState === true;
    } else {
      if (args.round === undefined) return blocked('missing_input:round');
      if (typeof args.consensState !== 'boolean') return blocked('missing_input:consensState');
      consensState = args.consensState;
    }
    const results = args.diagnosisResults === undefined && state.pending ? state.pending.results : args.diagnosisResults;
    let decision;
    try {
      decision = decideNextStep({
        active: true,
        consensState,
        round: state.round,
        maxRounds: state.maxRounds,
        diagnosisResults: results,
        agreedDiagnosis: args.agreedDiagnosis,
        diffReport: args.diffReport
      });
    } catch (error) {
      return blocked(error.message);
    }
    if (decision.action === 'stop-consensus') {
      workflows.delete(sessionId);
      return { ok: true, ...decision, sessionId, round: state.round, maxRounds: state.maxRounds };
    }
    if (decision.action === 'handoff-human') {
      workflows.delete(sessionId);
      const handoffEvent = { ...decision.stopHandoffEvent, sessionId };
      ctx.emit(EVENT_PREFIX + '/handoff', handoffEvent);
      return { ok: true, ...decision, stopHandoffEvent: handoffEvent, sessionId };
    }
    if (decision.action === 'need-diff-report') {
      state.status = 'awaiting-diff-report';
      state.pending = { round: state.round, results };
      const diffReportRequest = {
        sessionId,
        round: state.round,
        maxRounds: state.maxRounds,
        caseText: state.caseText,
        selfLearnedKnowledge: state.selfLearnedKnowledge,
        conflictingResults: results
      };
      ctx.emit(EVENT_PREFIX + '/diff-report-request', diffReportRequest);
      return { ok: true, ...decision, sessionId, round: state.round, maxRounds: state.maxRounds, diffReportRequest };
    }
    const nextRound = state.round + 1;
    const report = decision.diffReportPayload;
    const enrichedContext = assembleEnrichedContext({
      round: nextRound,
      caseText: state.caseText,
      selfLearnedKnowledge: state.selfLearnedKnowledge,
      conflictingResults: results,
      diffReport: report
    });
    state.round = nextRound;
    state.status = 'awaiting-round-outcome';
    state.pending = null;
    state.lastDiffReport = report;
    const roundRequest = {
      sessionId,
      round: nextRound,
      maxRounds: state.maxRounds,
      caseText: state.caseText,
      selfLearnedKnowledge: state.selfLearnedKnowledge,
      conflictingResults: results,
      diffReportPayload: report,
      enrichedContext
    };
    ctx.emit(EVENT_PREFIX + '/round-request', roundRequest);
    return { ok: true, ...decision, sessionId, round: nextRound, nextRound, maxRounds: state.maxRounds, enrichedContext, roundRequest };
  };

  const status = (sessionId) => {
    const state = workflows.get(sessionId);
    if (!state) return { ok: true, active: false, sessionId };
    return {
      ok: true,
      active: true,
      sessionId,
      round: state.round,
      maxRounds: state.maxRounds,
      status: state.status,
      pending: state.pending ? { round: state.pending.round } : null,
      hasLastDiffReport: typeof state.lastDiffReport === 'string'
    };
  };

  const clear = (sessionId) => {
    const cleaned = workflows.delete(sessionId);
    return { ok: true, cleaned };
  };

  ctx.provide(SERVICE_NAME, { begin, advance: advanc, advanc, status, clear });

  ctx.tools.register({
    name: toolName,
    description: 'MACD human-collaboration orchestration control: start a session-scoped workflow and report per-round judge outcome to stop on consensus, require and carry a difference report into the next round, or hand off final-round opinions to human physicians at max rounds.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['begin', 'advance'] },
        sessionId: { type: 'string' },
        caseText: { type: 'string' },
        selfLearnedKnowledge: { type: 'string' },
        maxRounds: { type: 'integer', minimum: 1 },
        round: { type: 'integer', minimum: 1 },
        consensState: { type: 'boolean' },
        diagnosisResults: { type: 'string' },
        agreedDiagnosis: { type: 'string' },
        diffReport: { type: 'string' }
      },
      required: ['action', 'sessionId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      if (args.action === 'begin') return begin(args);
      if (args.action === 'advance') return advanc(args);
      return blocked('invalid:action');
    }
  });

  ctx.effect(() => () => {
    workflows.clear();
  });
  return;
}
