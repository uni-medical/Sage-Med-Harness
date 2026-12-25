// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'evaluation-feedback';
export const inject = [];

const DEFAULT_REVIEW_INTERVAL = 4;

export function createReviewFeedbackState() {
  return {
    sessionId: null,
    cumulativeReport: '',
    queriesSinceLastReview: 0,
    pendingCritique: null,
    lastCritique: null,
    reviewCount: 0,
  };
}

export function shouldFireReview(state, interval = DEFAULT_REVIEW_INTERVAL) {
  if (!state) return false;
  const n = Number(interval);
  if (!Number.isFinite(n) || n <= 0) return false;
  return state.queriesSinceLastReview >= n;
}

export function buildReviewerPrompt(state, researchGoal = '') {
  const report = (state?.cumulativeReport || '').trim();
  return [
    'You are a reviewer LLM evaluating an in-progress research round.',
    'Produce a criticised focused on novelty, rigor, and direction.',
    'Use the cumulative report below. If the goal context is available, bind your criticism to it.',
    researchGoal ? 'Research goal: ' + researchGoal : '',
    'Cumulative report:\n' + report,
  ].filter(Boolean).join('\n\n');
}

export function applyReportStatus(state, reportText) {
  if (!state) return state;
  const text = (reportText == null ? '' : String(reportText)).trim();
  if (text) {
    state.cumulativeReport = state.cumulativeReport
      ? state.cumulativeReport + '\n\n' + text
      : text;
  }
  state.queriesSinceLastReview += 1;
  return state;
}

export function recordReviewCritique(state, critique) {
  if (!state) return state;
  const text = (critique == null ? '' : String(critique)).trim();
  if (!text) return state;
  state.lastCritique = text;
  state.pendingCritique = text;
  state.queriesSinceLastReview = 0;
  state.reviewCount += 1;
  return state;
}

export function consumeCritique(state) {
  if (!state || !state.pendingCritique) return null;
  const text = state.pendingCritique;
  state.pendingCritique = null;
  return text;
}

export function formatCritiqueContext(critique) {
  if (!critique) return '';
  return '\n\n[Prior round review critque]\n' + critique + '\n';
}

export function apply(ctx, config = {}) {
  const interval = config?.reviewInterval ?? DEFAULT_REVIEW_INTERVAL;
  const reviewHandler = config?.reviewer;
  const researchGoal = config?.researchGoal ?? '';
  const states = new Map();

  function getState(sessionId) {
    if (!sessionId) return null;
    let s = states.get(sessionId);
    if (!s) {
      s = createReviewFeedbackState();
      s.sessionId = sessionId;
      states.set(sessionId, s);
    }
    return s;
  }

  ctx.on('session/event', async (session, event) => {
    if (!session || !event || !event.type) return;
    const sid = session.id;
    if (sid == null) return;
    const state = getState(sid);
    if (!state) return;

    if (event.type === 'query/report' || event.type === 'round/report') {
      applyReportStatus(state, event.data?.report ?? event.data?.text ?? '');
      return;
    }

    if (event.type === 'turn/end' || event.type === 'step/end' || event.type === 'query/end' || event.type === 'session/end') {
      if (event.type === 'turn/end') {
        applyReportStatus(state, event.data?.report ?? event.data?.summary ?? '');
      }
      if (shouldFireReview(state, interval)) {
        const prompt = buildReviewerPrompt(state, researchGoal);
        let critque = '';
        if (typeof reviewHandler === 'function') {
          try {
            critque = await reviewHandler({ prompt, report: state.cumulativeReport, goal: researchGoal, state });
          } catch (_) {
            critque = '';
          }
        }
        if (!critque) {
          critque = 'Review critique unavailable; continue with current direction based on the cumulative report.';
        }
        recordReviewCritique(state, critque);
      }
      return;
    }

    if (event.type === 'query/start' || event.type === 'query/begin') {
      const pending = consumeCritique(state);
      if (pending && event.data && typeof event.data === 'object') {
        event.data.reviewCritique = pending;
        event.data.systemPromptAppend = formatCritiqueContext(pending);
      }
    }
  });

  ctx.on('session/end', (session) => {
    if (session?.id != null) states.delete(session.id);
  });

  ctx.provide('evaluationFeedback', {
    getReviewState: (sessionId) => states.get(sessionId) || null,
    consumeCritique: (sessionId) => consumeCritique(states.get(sessionId)),
    interval,
  });
}