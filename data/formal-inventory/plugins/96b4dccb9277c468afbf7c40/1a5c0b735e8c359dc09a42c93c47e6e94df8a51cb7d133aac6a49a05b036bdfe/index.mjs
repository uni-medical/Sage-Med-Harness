// LOCKED: false
// LOCKED: false
const PLUGIN_NAME = 'ctxbudget-summarizer';
const SECTION_NAME = 'ctxbudget-summarizer:context';
const DEFAULT_WINDOW_TOKENS = 65536;
const DEFAULT_RESERVE_RATIO = 0.05;
const DEFAULT_TRIGGER_RATIO = 0.8;
const DEFAULT_KEEP_RECENT = 4;

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  return value;
}

function assertPositiveInt(value, label) {
  assertFiniteNumber(value, label);
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive integer`);
  }
  return value;
}

function assertRatio(value, label) {
  assertFiniteNumber(value, label);
  if (value < 0 || value > 1) {
    throw new RangeError(`${label} must be within [0, 1]`);
  }
  return value;
}

// Deterministic token estimate: CJK chars count 1 each, other non-space chars
// count 1 per 4 chars (rounded up per run), whitespace runs count 1 per 8 chars.
function estimateTokens(text) {
  if (text === undefined || text === null) return 0;
  if (typeof text !== 'string') {
    throw new TypeError('estimateTokens expects a string');
  }
  let cjk = 0;
  let other = 0;
  let space = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code === 32 || code === 9 || code === 10 || code === 13) {
      space += 1;
    } else if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return cjk + Math.ceil(other / 4) + Math.ceil(space / 8);
}

// Model-visible text of one message. The role label and chat-format separators
// are structural, not content the model reads, so counting them would make the
// estimate depend on transport formatting. A bare string is treated as content.
function messageContentText(message) {
  if (message === undefined || message === null) return '';
  if (typeof message === 'string') return message;
  if (typeof message !== 'object') {
    throw new TypeError('message must be a string or object');
  }
  const parts = [];
  if (typeof message.content === 'string') {
    parts.push(message.content);
  } else if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (typeof block === 'string') parts.push(block);
      else if (block && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

// Sum of the model-visible content text across the history (role excluded).
function estimateMessagesTokens(messages) {
  if (!Array.isArray(messages)) {
    throw new TypeError('estimateMessagesTokens expects an array');
  }
  let total = 0;
  for (const message of messages) total += estimateTokens(messageContentText(message));
  return total;
}

function computeBudget(options = {}) {
  const windowTokens = assertPositiveInt(
    options.windowTokens === undefined ? DEFAULT_WINDOW_TOKENS : options.windowTokens,
    'windowTokens',
  );
  const reserveRatio = assertRatio(
    options.reserveRatio === undefined ? DEFAULT_RESERVE_RATIO : options.reserveRatio,
    'reserveRatio',
  );
  const triggerRatio = assertRatio(
    options.triggerRatio === undefined ? DEFAULT_TRIGGER_RATIO : options.triggerRatio,
    'triggerRatio',
  );
  const reserveTokens = Math.ceil(windowTokens * reserveRatio);
  const effectiveInputBudget = windowTokens - reserveTokens;
  if (effectiveInputBudget <= 0) {
    throw new RangeError('reserveRatio leaves no usable input budget');
  }
  const triggerTokens = Math.ceil(effectiveInputBudget * triggerRatio);
  return { windowTokens, reserveRatio, triggerRatio, reserveTokens, effectiveInputBudget, triggerTokens };
}

function shouldSummarize(estimatedTokens, budget) {
  assertFiniteNumber(estimatedTokens, 'estimatedTokens');
  if (estimatedTokens < 0) throw new RangeError('estimatedTokens must be >= 0');
  if (!budget || typeof budget !== 'object') {
    throw new TypeError('budget must be an object from computeBudget');
  }
  const triggerTokens = assertPositiveInt(budget.triggerTokens, 'budget.triggerTokens');
  return estimatedTokens >= triggerTokens;
}

function planCompaction(messages, options = {}) {
  if (!Array.isArray(messages)) {
    throw new TypeError('planCompaction expects an array of messages');
  }
  const keepRecent = assertPositiveInt(
    options.keepRecent === undefined ? DEFAULT_KEEP_RECENT : options.keepRecent,
    'keepRecent',
  );
  const enabled = options.enabled === undefined ? true : Boolean(options.enabled);
  const budget = options.budget || computeBudget(options);
  const estimatedTokens = estimateMessagesTokens(messages);
  const triggered = enabled && shouldSummarize(estimatedTokens, budget);
  const splitAt = Math.max(0, messages.length - keepRecent);
  const prefix = messages.slice(0, splitAt);
  const recent = messages.slice(splitAt);
  const prefixTokens = estimateMessagesTokens(prefix);
  const recentTokens = estimateMessagesTokens(recent);
  return {
    enabled,
    triggered,
    estimatedTokens,
    triggerTokens: budget.triggerTokens,
    effectiveInputBudget: budget.effectiveInputBudget,
    splitAt,
    prefix,
    recent,
    prefixTokens,
    recentTokens,
    summaryRequest: triggered
      ? {
          kind: 'summarize-prefix',
          messageCount: prefix.length,
          estimatedTokens: prefixTokens,
          instruction:
            'Summarize the earlier conversation turns, preserving clinical facts with their dates and source locations, and note whether each item is ongoing or ended.',
        }
      : null,
  };
}

function applyCompaction(plan, summaryText, options = {}) {
  if (!plan || typeof plan !== 'object') {
    throw new TypeError('applyCompaction expects a plan from planCompaction');
  }
  if (!Array.isArray(plan.recent)) {
    throw new TypeError('plan.recent must be an array');
  }
  if (!plan.triggered) {
    return {
      compacted: false,
      messages: plan.prefix.concat(plan.recent),
      summaryEvent: null,
      summaryTokens: 0,
      estimatedTokens: plan.estimatedTokens,
    };
  }
  if (typeof summaryText !== 'string' || summaryText.trim() === '') {
    throw new TypeError('applyCompaction requires a non-empty summary string when triggered');
  }
  const summaryTokens = estimateTokens(summaryText);
  const summaryMessage = {
    role: 'system',
    content: `[${PLUGIN_NAME} summary of ${plan.prefix.length} earlier turns]\n${summaryText}`,
  };
  const messages = [summaryMessage, ...plan.recent];
  const estimatedTokens = estimateMessagesTokens(messages);
  return {
    compacted: true,
    messages,
    summaryEvent: {
      summarizedMessages: plan.prefix.length,
      prefixTokens: plan.prefixTokens,
      summaryTokens,
      recentTokens: plan.recentTokens,
      estimatedTokensBefore: plan.estimatedTokens,
      estimatedTokensAfter: estimatedTokens,
      model: typeof options.model === 'string' ? options.model : null,
    },
    summaryTokens,
    estimatedTokens,
  };
}

function createState(config = {}) {
  const budget = computeBudget(config);
  return {
    budget,
    enabled: config.enableSummarization === undefined ? true : Boolean(config.enableSummarization),
    keepRecent: config.keepRecent === undefined ? DEFAULT_KEEP_RECENT : config.keepRecent,
    overflowCount: 0,
    summaryEvents: [],
    lastEstimatedTokens: 0,
    lastCompacted: false,
  };
}

function renderContextText(state) {
  const b = state.budget;
  const lines = [
    `Context budget: window=${b.windowTokens} tokens, reserve=${b.reserveTokens} (${Math.round(b.reserveRatio * 100)}%), effective input budget=${b.effectiveInputBudget}, summarize trigger=${b.triggerTokens} (${Math.round(b.triggerRatio * 100)}% of effective budget).`,
    `Summarization is ${state.enabled ? 'enabled' : 'disabled (full accumulated history is retained)'}.`,
    `Last estimated input: ${state.lastEstimatedTokens} tokens; last turn compacted: ${state.lastCompacted ? 'yes' : 'no'}.`,
    `Recorded summary events: ${state.summaryEvents.length}; recorded overflows: ${state.overflowCount}.`,
    'When the estimated input reaches the trigger, summarize earlier turns and keep the most recent turns verbatim; preserve clinical facts with dates and source locations, and mark whether each item is ongoing or ended.',
  ];
  return lines.join('\n');
}

export const name = PLUGIN_NAME;
export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('apply requires a DSH plugin context');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new TypeError('apply requires ctx.systemPrompt.context');
  }
  const state = createState(config);

  ctx.systemPrompt.context({
    name: SECTION_NAME,
    order: 40,
    text: () => renderContextText(state),
  });

  const service = {
    name: PLUGIN_NAME,
    budget: state.budget,
    isEnabled: () => state.enabled,
    setEnabled(value) {
      state.enabled = Boolean(value);
      return state.enabled;
    },
    observe(messages) {
      const plan = planCompaction(messages, {
        budget: state.budget,
        keepRecent: state.keepRecent,
        enabled: state.enabled,
      });
      state.lastEstimatedTokens = plan.estimatedTokens;
      if (plan.estimatedTokens > state.budget.effectiveInputBudget) {
        state.overflowCount += 1;
      }
      return plan;
    },
    commit(plan, summaryText, options = {}) {
      const result = applyCompaction(plan, summaryText, options);
      state.lastCompacted = result.compacted;
      state.lastEstimatedTokens = result.estimatedTokens;
      if (result.summaryEvent) state.summaryEvents.push(result.summaryEvent);
      return result;
    },
    stats() {
      return {
        enabled: state.enabled,
        budget: { ...state.budget },
        overflowCount: state.overflowCount,
        summaryCount: state.summaryEvents.length,
        summaryEvents: state.summaryEvents.map((event) => ({ ...event })),
        lastEstimatedTokens: state.lastEstimatedTokens,
        lastCompacted: state.lastCompacted,
      };
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PLUGIN_NAME}Service`, service);
  }
  return service;
}

export const __internals = {
  estimateTokens,
  estimateMessagesTokens,
  computeBudget,
  shouldSummarize,
  planCompaction,
  applyCompaction,
  createState,
  renderContextText,
  SECTION_NAME,
};