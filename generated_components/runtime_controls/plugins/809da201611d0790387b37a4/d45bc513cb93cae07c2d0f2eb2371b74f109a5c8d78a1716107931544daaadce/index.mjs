// LOCKED: false
export const name = 'photo-followup-context-retention';
export const inject = ['systemPrompt', 'tools'];

const sectionName = 'photo-followup-context-retention.visual-context';
const recordToolName = 'pfcr_record_photo_context';
const clearToolName = 'pfcr_clear_photo_context';

export function validNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function assertState(state) {
  if (!state || !(state.sessions instanceof Map)) {
    throw new Error('invalid photo context state');
  }
}

export function createPhotoContextState() {
  return { sessions: new Map() };
}

export function recordPhotoContext(state, payload) {
  assertState(state);
  if (!payload || typeof payload !== 'object') {
    throw new Error('missing photo context payload');
  }
  const sessionId = payload.sessionId;
  const photoEventId = payload.photoEventId;
  const visualContext = payload.visualContext;
  if (!validNonEmptyString(sessionId)) throw new Error('missing sessionId');
  if (!validNonEmptyString(photoEventId)) throw new Error('missing photoEventId');
  if (!validNonEmptyString(visualContext)) throw new Error('missing visualContext');
  state.sessions.set(sessionId, { photoEventId: photoEventId, visualContext: visualContext });
  return { ok: true, sessionId: sessionId, photoEventId: photoEventId };
}

export function getPhotoContext(state, sessionId) {
  assertState(state);
  if (!validNonEmptyString(sessionId)) return null;
  const entry = state.sessions.get(sessionId);
  if (!entry) return null;
  return { photoEventId: entry.photoEventId, visualContext: entry.visualContext };
}

export function clearPhotoContext(state, sessionId) {
  assertState(state);
  if (!validNonEmptyString(sessionId)) throw new Error('missing sessionId');
  const deleted = state.sessions.delete(sessionId);
  return { ok: true, sessionId: sessionId, deleted: deleted };
}

export function buildVisualContextInjection(state, sessionId, isEnabled = true) {
  assertState(state);
  if (isEnabled === false) return '';
  const entry = getPhotoContext(state, sessionId);
  if (!entry) return '';
  return [
    '## Photo visual context (abstract synthetic state)',
    'A photo capture has completed in this session. Use the stored visual context below to answer natural-language follow-up questions without asking the user to capture the photo again.',
    'Photo event: ' + entry.photoEventId,
    'Visual context:',
    entry.visualContext
  ].join('\n');
}

export function resolvePromptSessionId(assembleCtx) {
  if (validNonEmptyString(assembleCtx)) return assembleCtx;
  if (!assembleCtx || typeof assembleCtx !== 'object') return null;
  const candidates = [
    typeof assembleCtx.session === 'string' ? assembleCtx.session : undefined,
    assembleCtx.session?.id,
    assembleCtx.session?.sessionId,
    assembleCtx.agent?.session?.id,
    assembleCtx.agent?.session?.sessionId,
    assembleCtx.sessionId,
    assembleCtx.agent?.sessionId,
    assembleCtx.context?.sessionId,
    assembleCtx.context?.session?.id
  ];
  for (let i = 0; i < candidates.length; i += 1) {
    if (validNonEmptyString(candidates[i])) return candidates[i];
  }
  return null;
}

export function resolveToolSessionId(args, exec) {
  const session = exec?.agent?.session;
  if (typeof session === 'string' && validNonEmptyString(session)) return session;
  if (session && validNonEmptyString(session.id)) return session.id;
  if (session && validNonEmptyString(session.sessionId)) return session.sessionId;
  if (exec?.agent && validNonEmptyString(exec.agent.sessionId)) return exec.agent.sessionId;
  if (args && validNonEmptyString(args.sessionId)) return args.sessionId;
  return null;
}

export function apply(ctx, config = {}) {
  const isEnabled = config?.enabled !== false;
  const photoState = createPhotoContextState();

  ctx.effect(() => () => {
    photoState.sessions.clear();
  });

  ctx.systemPrompt.section({
    name: sectionName,
    order: 800,
    text: (assembleCtx) => {
      const sessionId = resolvePromptSessionId(assembleCtx);
      if (!sessionId) return '';
      return buildVisualContextInjection(photoState, sessionId, isEnabled);
    }
  });

  ctx.tools.register({
    name: recordToolName,
    description: 'Record an abstract synthetic photo-capture event and its visual context for one session, so later natural-language follow-up questions in that session can reuse it without recapturing. Only synthetic abstract context text is accepted; no image, personal record or clinical data.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Target session id used when no agent session is present; otherwise the agent session id takes precedence.' },
        photoEventId: { type: 'string', description: 'Unique id supplied by the caller for this abstract photo-capture event.' },
        visualContext: { type: 'string', description: 'Abstract synthetic visual context text retained for follow-up questions.' }
      },
      required: ['photoEventId', 'visualContext']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isEnabled) return { ok: false, reason: 'photo-followup-context-retention is disabled' };
      const sessionId = resolveToolSessionId(args, exec);
      if (!sessionId) return { ok: false, reason: 'missing sessionId: provide args.sessionId or invoke with an agent session' };
      if (!validNonEmptyString(args.photoEventId)) return { ok: false, reason: 'photoEventId must be a non-empty string' };
      if (!validNonEmptyString(args.visualContext)) return { ok: false, reason: 'visualContext must be a non-empty string' };
      return recordPhotoContext(photoState, { sessionId: sessionId, photoEventId: args.photoEventId, visualContext: args.visualContext });
    }
  });

  ctx.tools.register({
    name: clearToolName,
    description: 'Clear stored synthetic photo visual context for one session. Does not emit or create fake session events.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Target session id used when no agent session is present; otherwise the agent session id takes precedence.' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isEnabled) return { ok: false, reason: 'photo-followup-context-retention is disabled' };
      const sessionId = resolveToolSessionId(args, exec);
      if (!sessionId) return { ok: false, reason: 'missing sessionId: provide args.sessionId or invoke with an agent session' };
      return clearPhotoContext(photoState, sessionId);
    }
  });
}
