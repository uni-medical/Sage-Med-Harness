// LOCKED: false
const acceptableTag = 'acceptable-summarization-difference';
const otherTag = 'other-inconsistency';
const mismatchMarker = 'findings-impression-mismatch';
const candidateEventType = 'med-summary-diff-suppression/candidate-difference';

export const name = 'med-summary-diff-suppression';
export const inject = ['tools'];

/**
 * Resolve the enable switch from host config.
 * @param {object|undefined} config
 * @returns {boolean}
 */
export function resolveInitialFilterOn(config) {
  const value = config?.enabled;
  if (value === undefined) return true;
  if (typeof value !== 'boolean') {
    throw new Error('med-summary-diff-suppression: config.enabled must be a boolean');
  }
  return value;
}

/**
 * Decide disposition for one annotated candidate event using only its abstract tag.
 * @param {object} candidate
 * @param {boolean} filterOn
 * @returns {object}
 */
export function evaluateCandidate(candidate, filterOn) {
  if (typeof filterOn !== 'boolean') {
    throw new Error('med-summary-diff-suppression: filterOn must be a boolean');
  }
  if (candidate === null || typeof candidate !== 'object') {
    throw new Error('med-summary-diff-suppression: candidate event object required');
  }
  if (typeof candidate.eventId !== 'string' || candidate.eventId.trim().length === 0) {
    throw new Error('med-summary-diff-suppression: eventId must be a non-empty string');
  }
  if (candidate.category !== acceptableTag && candidate.category !== otherTag) {
    throw new Error('med-summary-diff-suppression: category must be an abstract host-supplied tag');
  }
  if (filterOn && candidate.category === acceptableTag) {
    return {
      eventId: candidate.eventId,
      category: candidate.category,
      disposition: 'suppressed',
      reported: false,
      marker: null
    };
  }
  return {
    eventId: candidate.eventId,
    category: candidate.category,
    disposition: 'reported',
    reported: true,
    marker: mismatchMarker
  };
}

/**
 * Apply one candidate to a report-state snapshot without mutating the input.
 * @param {object} state
 * @param {object} candidate
 * @param {boolean} filterOn
 * @returns {object}
 */
export function processCandidate(state, candidate, filterOn) {
  const current = Array.isArray(state?.reports) ? state.reports : [];
  const outcome = evaluateCandidate(candidate, filterOn);
  const reports = outcome.reported
    ? current.concat([{ eventId: outcome.eventId, category: outcome.category, marker: outcome.marker }])
    : current.slice();
  return { outcome, reports };
}

function stateForSession(states, fallback, session) {
  if (session === null || (typeof session !== 'object' && typeof session !== 'function')) {
    return fallback;
  }
  let state = states.get(session);
  if (state === undefined) {
    state = { reports: [] };
    states.set(session, state);
  }
  return state;
}

function stateForExec(states, fallback, exec) {
  return stateForSession(states, fallback, exec?.agent?.session);
}

export function apply(ctx, config = {}) {
  let filterOn = resolveInitialFilterOn(config);
  const sessionStates = new WeakMap();
  const noSessionState = { reports: [] };
  const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];

  ctx.tools.register({
    name: 'med-summary-diff-suppression-ingest',
    description: 'Filter one annotated candidate difference for the current session. A candidate tagged as an acceptable summarization difference is suppressed when the control is on; other inconsistencies continue to the reporting list with a Findings-Impressions mismatch marker. The category is read only from the host-supplied abstract tag.',
    parameters: {
      type: 'object',
      properties: {
        eventId: { type: 'string', description: 'Host-supplied candidate event identifier.' },
        category: {
          type: 'string',
          enum: [acceptableTag, otherTag],
          description: 'Abstract host-supplied class.'
        }
      },
      required: ['eventId', 'category'],
      additionalProperties: false
    },
    output: { schema: {}, render },
    execute: async (args, exec) => {
      const state = stateForExec(sessionStates, noSessionState, exec);
      const next = processCandidate(state, args, filterOn);
      state.reports = next.reports;
      return next.outcome;
    }
  });

  ctx.tools.register({
    name: 'med-summary-diff-suppression-report',
    description: 'Read the live enable switch and the reported mismatch entries for the current session (or the isolated no-session bucket for bare calls).',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false
    },
    output: { schema: {}, render },
    execute: async (_args, exec) => {
      const state = stateForExec(sessionStates, noSessionState, exec);
      return {
        enabled: filterOn,
        reports: state.reports.map((entry) => ({
          eventId: entry.eventId,
          category: entry.category,
          marker: entry.marker
        }))
      };
    }
  });

  ctx.tools.register({
    name: 'med-summary-diff-suppression-switch',
    description: 'Set the independent enable switch for summary-difference suppression at runtime.',
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'Whether acceptable summarization differences are suppressed.' }
      },
      required: ['enabled'],
      additionalProperties: false
    },
    output: { schema: {}, render },
    execute: async (args) => {
      if (typeof args?.enabled !== 'boolean') {
        throw new Error('med-summary-diff-suppression: enabled must be a boolean');
      }
      filterOn = args.enabled;
      return { enabled: filterOn };
    }
  });

  ctx.on('session/event', (session, event) => {
    const data = event?.data;
    const candidate = data?.type === candidateEventType
      ? data
      : (event?.type === candidateEventType ? event : null);
    if (candidate === null) return;
    try {
      const state = stateForSession(sessionStates, noSessionState, session);
      const next = processCandidate(
        state,
        { eventId: candidate.eventId, category: candidate.category },
        filterOn
      );
      state.reports = next.reports;
    } catch {
      // Unknown abstract tags are not guessed and are not converted into reports.
    }
  });
}
