// LOCKED: false
export const name = 'emotion-condition-control';
export const inject = ['systemPrompt', 'tools'];

export const EMOTION_AWARE_MODE = 'emotion-aware';
export const BASELINE_MODE = 'baseline';
export const EMOTION_INPUT_TOOL_NAME = 'emotion-condition-input';

const DEFAULT_VALID_EMOTIONS = ['anxious', 'hopeful', 'frustrated', 'concerned'];
const DEFAULT_NEUTRAL_CONTEXT = 'neutral';
const DEFAULT_TONE_INSTRUCTION = 'Adjust response tone and phrasing to be supportive and appropriate.';
const DEFAULT_SESSION_KEY = 'session:__default__';

export function normalizeConfig(config = {}) {
  const configErrors = [];
  let raw = {};
  if (config === undefined || config === null) {
    raw = {};
  } else if (typeof config === 'object' && !Array.isArray(config)) {
    raw = config;
  } else {
    configErrors.push('config:object');
  }

  let en = true;
  if (raw.en === undefined) {
    en = true;
  } else if (typeof raw.en === 'boolean') {
    en = raw.en;
  } else {
    configErrors.push('en:boolean');
    en = false;
  }

  let validEmotions = [];
  if (raw.validEmotions === undefined) {
    validEmotions = DEFAULT_VALID_EMOTIONS.slice();
  } else if (Array.isArray(raw.validEmotions)) {
    validEmotions = [];
    for (const item of raw.validEmotions) {
      if (typeof item !== 'string' || item.trim() === '' || item.includes('\n') || item.includes('\r')) {
        configErrors.push('validEmotions:single-line-string-array');
        validEmotions = [];
        break;
      }
      const word = item.trim();
      if (!validEmotions.includes(word)) validEmotions.push(word);
    }
  } else {
    configErrors.push('validEmotions:string-array');
    validEmotions = [];
  }

  let neutralContext;
  if (raw.neutralContext === undefined) {
    neutralContext = DEFAULT_NEUTRAL_CONTEXT;
  } else if (typeof raw.neutralContext === 'string' && raw.neutralContext.trim() !== '') {
    neutralContext = raw.neutralContext.trim();
  } else {
    configErrors.push('neutralContext:non-empty-string');
    neutralContext = '';
  }

  let toneInstruction;
  if (raw.toneInstruction === undefined) {
    toneInstruction = DEFAULT_TONE_INSTRUCTION;
  } else if (typeof raw.toneInstruction === 'string' && raw.toneInstruction.trim() !== '') {
    toneInstruction = raw.toneInstruction.trim();
  } else {
    configErrors.push('toneInstruction:non-empty-string');
    toneInstruction = '';
  }

  return { en, validEmotions, neutralContext, toneInstruction, configErrors };
}

export function parseEmotionOutput(rawEmotionOutput, validEmotions) {
  if (typeof rawEmotionOutput !== 'string' || !Array.isArray(validEmotions)) return null;
  const trimmed = rawEmotionOutput.trim();
  if (trimmed === '') return null;
  for (const word of validEmotions) {
    if (typeof word === 'string') {
      const candidate = word.trim();
      if (candidate !== '' && candidate === trimmed) return candidate;
    }
  }
  return null;
}

function resolveCondition(input, cfg) {
  const mode = input && typeof input.mode === 'string' ? input.mode : null;
  const rawEmotionOutput = input && typeof input.rawEmotionOutput === 'string' ? input.rawEmotionOutput : null;

  if (!cfg.en || cfg.configErrors.length > 0) {
    return {
      enabled: false,
      mode,
      parsedEmotion: null,
      usedNeutralContext: false,
      promtText: '',
      promptText: ''
    };
  }

  if (mode !== EMOTION_AWARE_MODE && mode !== BASELINE_MODE) {
    return {
      enabled: false,
      mode,
      parsedEmotion: null,
      usedNeutralContext: false,
      promptText: ''
    };
  }

  if (mode === BASELINE_MODE) {
    return {
      enabled: true,
      mode,
      parsedEmotion: null,
      usedNeutralContext: false,
      promptText: ''
    };
  }

  const parsedEmotion = parseEmotionOutput(rawEmotionOutput, cfg.validEmotions);
  if (parsedEmotion !== null) {
    return {
      enabled: true,
      mode,
      parsedEmotion,
      usedNeutralContext: false,
      promptText: `Emotional context: ${parsedEmotion}\n${cfg.toneInstruction}`
    };
  }

  return {
    enabled: true,
    mode,
    parsedEmotion: null,
    usedNeutralContext: true,
    promptText: `Emotional context: ${cfg.neutralContext}`
  };
}

export function resolveEmotionCondition(input = {}, config = {}) {
  return resolveCondition(input, normalizeConfig(config));
}

function sessionKeyFromId(sessionId) {
  return typeof sessionId === 'string' && sessionId.length > 0 ? `session:${sessionId}` : DEFAULT_SESSION_KEY;
}

function sessionKeyFromExec(exec) {
  const session = exec && exec.agent && exec.agent.session;
  const id = session && (session.id || session.sessionId);
  return sessionKeyFromId(id);
}

function sessionKeyFromAssemble(assembleCtx) {
  if (!assembleCtx || typeof assembleCtx !== 'object') return DEFAULT_SESSION_KEY;
  const session = assembleCtx.session || (assembleCtx.agent && assembleCtx.agent.session) || null;
  const id = assembleCtx.sessionId || (session && (session.id || session.sessionId));
  return sessionKeyFromId(id);
}

export function apply(ctx, config = {}) {
  const effectiveConfig = normalizeConfig(config);
  const sessionStates = new Map();

  ctx.systemPrompt.section({
    name: 'emotion-condition-control.context',
    order: 80,
    text: (assembleCtx) => {
      if (!effectiveConfig.en || effectiveConfig.configErrors.length > 0) return '';
      const state = sessionStates.get(sessionKeyFromAssemble(assembleCtx));
      if (!state) return '';
      return resolveCondition(state, effectiveConfig).promptText;
    }
  });

  ctx.tools.register({
    name: EMOTION_INPUT_TOOL_NAME,
    description: 'Record an abstract emotion-detector raw output and mode for this session so the emotion condition prompt section can validate and inject or suppress emotional context. Synthetic labels only; no clinical assessment.',
    parameters: {
      type: 'object',
      properties: {
        rawEmotionOutput: { type: 'string', description: 'Raw abstract emotion label or invalid synthetic output.' },
        mode: { type: 'string', enum: [EMOTION_AWARE_MODE, BASELINE_MODE], description: 'Emotion-aware or baseline generation mode.' }
      },
      required: ['rawEmotionOutput', 'mode']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object');
      if (typeof args.rawEmotionOutput !== 'string') throw new Error('rawEmotionOutput must be a string');
      if (args.mode !== EMOTION_AWARE_MODE && args.mode !== BASELINE_MODE) {
        throw new Error(`mode must be ${EMOTION_AWARE_MODE} or ${BASELINE_MODE}`);
      }
      if (effectiveConfig.configErrors.length > 0) {
        return { recorded: false, reason: 'invalid-config', fields: effectiveConfig.configErrors.slice() };
      }
      if (!effectiveConfig.en) {
        return { recorded: false, reason: 'disabled' };
      }
      const key = sessionKeyFromExec(exec);
      sessionStates.set(key, { rawEmotionOutput: args.rawEmotionOutput, mode: args.mode });
      return { recorded: true, mode: args.mode };
    }
  });

  ctx.effect(() => () => {
    sessionStates.clear();
  });
}