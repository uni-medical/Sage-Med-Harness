// LOCKED: false
export const name = 'evaluation-feedback';

export const inject = ['tools'];

export function apply(ctx, config = {}) {
  const states = new Map();

  function getState(sessionId) {
    const id = sessionId || '__default__';
    let st = states.get(id);
    if (!st) {
      st = {
        criteria: ['responsiveness', 'evidenceStrength', 'thoroughness'],
        rounds: [],
        openGaps: [],
        verdict: null,
        targetedSteps: new Set(),
        gates: new Map(),
        lastVerdict: null,
        reregistrations: 0,
      };
    }
    if (!states.has(id)) states.set(id, st);
    return st;
  }

  function evaluateOutput(st, output, toolResults) {
    const text = typeof output === 'string' ? output : (output && output.text) || '';
    const trimmed = text.trim();
    const hasEvidence = Array.isArray(toolResults) && toolResults.some(r => r && !r.isError);
    const hasContent = trimmed.length > 0;
    const codes = [];
    if (!hasContent) {
      codes.push({ code: 'responsiveness', detail: 'output is empty' });
      codes.push({ code: 'thoroughness', detail: 'analysis not present' });
    }
    const assertiveContent = hasContent && /\b(is|are|must|should|significant|demonstrat\w*|indicat\w*|caus\w*|show\w*|prove\w*|conclu\w*)\b/i.test(trimmed);
    if (assertiveContent && !hasEvidence) {
      codes.push({ code: 'evidenceStrength', detail: 'assertion without associated tool or data evidence' });
    }
    return { passed: codes.length === 0, gaps: codes };
  }

  function recordRound(st, event) {
    const round = {
      stepId: event.stepId ?? null,
      agentId: event.agentId ?? null,
      output: event.output ?? '',
      toolResults: Array.isArray(event.toolResults) ? event.toolResults : [],
      ts: event.ts ?? null,
    };
    const { passed, gaps } = evaluateOutput(st, round.output, round.toolResults);
    round.passed = passed;
    round.gaps = gaps;
    st.rounds.push(round);
    st.verdict = passed ? 'pass' : 'fail';
    st.lastVerdict = st.verdict;
    if (passed) {
      st.openGaps = [];
    } else {
      st.openGaps = gaps.map(g => ({ ...g }));
    }
    return round;
  }

  function requestRedispatch(st, round, sessionId) {
    const stepId = round.stepId;
    const feedback = {
      action: 're-delegate',
      toStepId: stepId,
      agentId: round.agentId,
      gaps: st.openGaps.map(g => ({ ...g })),
      sessionId,
    };
    st.reregistrations += 1;
    return feedback;
  }

  function gateFor(st, stepId) {
    if (!stepId) return { blocked: st.verdict !== 'pass', reason: 'noStepId' };
    const g = st.gates.get(stepId);
    if (!g) return { blocked: true, reason: 'noReviewRecord' };
    return { blocked: !g.passed, reason: g.passed ? 'pass' : 'fail' };
  }

  function stepOutputEvent(state, session, event) {
    const sid = session?.id ?? '__default__';
    const st = getState(sid);
    const data = event?.data || {};
    const stepId = data.stepId ?? data.stepld ?? event?.stepId ?? null;
    const agentId = data.agentId ?? data.agentid ?? data.agent?.id ?? null;
    const output = data.output ?? data.message?.text ?? data.text ?? data.message ?? '';
    const toolResults = data.toolResults ?? (data.toolResult ? [data.toolResult] : []);
    const round = recordRound(st, { stepId, agentId, output, toolResults, ts: event?.ts });
    st.gates.set(stepId, { passed: round.passed, gaps: round.gaps });
    if (!round.passed) {
      st.targetedSteps.add(stepId);
      const fb = requestRedispatch(st, round, sid);
      st.lastFeedback = fb;
      return { action: 're-dispatch', feedback: fb, round };
    }
    return { action: 'allow', round };
  }

  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'step/output') return undefined;
    return stepOutputEvent('step/output', session, event);
  });

  ctx.provide('evalFed', {
    name: 'evalFed',
    read: (sessionId) => getState(sessionId),
    getState: (sessionId) => {
      const st = getState(sessionId);
      return {
        verdict: st.verdict,
        openGaps: st.openGaps.map(g => ({ ...g })),
        rounds: st.rounds.length,
        reregistrations: st.reregistrations,
        lastFeedback: st.lastFeedback || null,
      };
    },
    recordRound: (sessionId, round) => {
      const st = getState(sessionId);
      const r = recordRound(st, round || {});
      if (r.stepId) st.gates.set(r.stepId, { passed: r.passed, gaps: r.gaps });
      else st.gates.set('__untagged__', { passed: r.passed, gaps: r.gaps });
      if (!r.passed) {
        st.targetedSteps.add(r.stepId ?? null);
        st.lastFeedback = requestRedispatch(st, r, sessionId);
      }
      return { round: r, verdict: st.verdict, feedback: st.lastFeedback || null };
    },
    gate: (sessionId, stepId) => gateFor(getState(sessionId), stepId),
    clear: (sessionId) => { states.delete(sessionId || '__default__'); },
    get: (sessionId) => {
      const st = states.get(sessionId || '__default__');
      if (!st) return null;
      return { verdict: st.verdict, openGaps: st.openGaps.map(g => ({ ...g })) };
    },
    _internal: { getState, evaluateOutput, gateFor },
  });

  ctx.tools.register({
    name: 'evalFeedbackReview',
    description: 'Read or record the evaluation-feedback review state for a session; records a round, produces pass/fail verdict and feedback gaps, and exposes gate/redispatch decisions relative to step outputs.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        action: { type: 'string', enum: ['read', 'record', 'gate', 'clear'] },
        stepId: { type: 'string' },
        agentId: { type: 'string' },
        output: { type: 'string' },
        toolResults: {
          type: 'array',
          items: {
            type: 'object',
            properties: { isError: { type: 'boolean' }, name: { type: 'string' } },
          },
        },
      },
      required: ['action'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const sessionId = args.sessionId ?? exec?.agent?.session?.id ?? '__default__';
      const st = getState(sessionId);
      if (args.action === 'read') {
        return { sessionId, verdict: st.verdict, openGaps: st.openGaps.map(g => ({ ...g })), reregistrations: st.reregistrations, lastFeedback: st.lastFeedback || null };
      }
      if (args.action === 'gate') {
        return { sessionId, stepId: args.stepId, ...gateFor(st, args.stepId) };
      }
      if (args.action === 'clear') {
        states.delete(sessionId);
        return { sessionId, cleared: true };
      }
      if (args.action === 'record') {
        const round = recordRound(st, { stepId: args.stepId, agentId: args.agentId, output: args.output || '', toolResults: args.toolResults || [] });
        if (args.stepId) st.gates.set(args.stepId, { passed: round.passed, gaps: round.gaps });
        if (!round.passed) {
          st.targetedSteps.add(args.stepId ?? null);
          st.lastFeedback = requestRedispatch(st, round, sessionId);
        }
        return { sessionId, passed: round.passed, gaps: round.gaps.map(g => ({ ...g })), verdict: st.verdict, feedback: st.lastFeedback || null, gate: args.stepId ? gateFor(st, args.stepId) : null };
      }
      throw new Error('unknown action');
    },
  });

  ctx.effect(() => () => { states.clear(); });
}

export function evaluateOutput(stateOrNull, output, toolResults) {
  const text = typeof output === 'string' ? output : (output && output.text) || '';
  const trimmed = text.trim();
  const hasEvidence = Array.isArray(toolResults) && toolResults.some(r => r && !r.isError);
  const hasContent = trimmed.length > 0;
  const gaps = [];
  if (!hasContent) {
    gaps.push({ code: 'responsiveness', detail: 'output is empty' });
    gaps.push({ code: 'thoroughness', detail: 'analysis not present' });
  }
  const assertive = hasContent && /\b(is|are|must|should|significant|demonstrat\w*|indicat\w*|caus\w*|show\w*|prove\w*|conclu\w*)\b/i.test(trimmed);
  if (assertive && !hasEvidence) {
    gaps.push({ code: 'evidenceStrength', detail: 'assertion without associated tool or data evidence' });
  }
  return { passed: gaps.length === 0, gaps };
}
