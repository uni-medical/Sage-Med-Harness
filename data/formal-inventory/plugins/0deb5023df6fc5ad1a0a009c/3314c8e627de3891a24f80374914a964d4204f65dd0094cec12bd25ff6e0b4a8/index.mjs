// LOCKED: false
// LOCKED: false
// SkemEx bounded ReAct control skeleton: strict per-step protocol parsing,
// step-prompt assembly with a bounded step budget (7 steps), corrective
// observations, forced convergence at the budget boundary, and a fallback
// answer. Published as the uniquely prefixed runtime service
// `skemexOrchestration` plus one model-visible system prompt section.
// The plugin never calls a model, executes tools, or reads files itself: the
// caller owns execution, which keeps the control skeleton independently
// verifiable.
const PREFIX = 'skemexOrchestration';
const SERVICE_NAME = PREFIX;
const SECTION_NAME = `${PREFIX}-protocol`;
const DEFAULT_MAX_STEPS = 7;
const TAG_RE = /<(planning|reasoning|tool|response)>([\s\S]*?)<\/\1>/g;

// Stable rejection reasons. `misordered_action` is the structural violation of
// this plugin's own FORMAT REMINDER: the single action block must immediately
// follow the <reasoning> block, so an action emitted before its reasoning (or
// separated from it by another block) is rejected instead of silently accepted.
const PARSE_REASONS = [
  'no_structured_block',
  'missing_reasoning',
  'missing_action',
  'multiple_actions',
  'misordered_action',
  'missing_action_input',
  'empty_action',
  'invalid_json',
  'non_object_input',
  'unknown_tool',
  'empty_response',
];

function stripFences(s) {
  return s.replace(/```[a-zA-Z]*\n?/g, '').replace(/```/g, '');
}

function extractBlocks(text) {
  const blocks = [];
  const src = String(text == null ? '' : text);
  TAG_RE.lastIndex = 0;
  let m;
  while ((m = TAG_RE.exec(src)) !== null) {
    blocks.push({ tag: m[1], body: m[2] });
  }
  return blocks;
}

function parseToolBody(body) {
  const raw = stripFences(String(body == null ? '' : body)).trim();
  const actionMatch = raw.match(/Action\s*:\s*([^\n]+)/);
  const inputMatch = raw.match(/Action\s*Input\s*:\s*([\s\S]+)$/);
  if (!actionMatch) return { ok: false, reason: 'missing_action' };
  if (!inputMatch) return { ok: false, reason: 'missing_action_input' };
  const toolName = actionMatch[1].trim();
  if (!toolName) return { ok: false, reason: 'empty_action' };
  const inputText = inputMatch[1].trim();
  let input;
  try {
    input = JSON.parse(inputText);
  } catch (e) {
    return { ok: false, reason: 'invalid_json', toolName };
  }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, reason: 'non_object_input', toolName };
  }
  return { ok: true, toolName, input };
}

/**
 * The single action block must be immediately preceded by a <reasoning> block.
 * Only <planning> (and earlier reasoning) may appear before that reasoning, so
 * `<tool>…</tool><reasoning>…</reasoning>` and
 * `<reasoning>…</reasoning><planning>…</planning><tool>…</tool>` are rejected.
 */
function isActionImmediatelyAfterReasoning(blocks, actionIndex) {
  const previous = blocks[actionIndex - 1];
  if (!previous || previous.tag !== 'reasoning') return false;
  for (let i = 0; i < actionIndex - 1; i += 1) {
    const tag = blocks[i].tag;
    if (tag !== 'planning' && tag !== 'reasoning') return false;
  }
  return true;
}

export function parseModelOutput(text, options = {}) {
  const knownTools = Array.isArray(options.knownTools) ? options.knownTools : null;
  const blocks = extractBlocks(text);
  if (blocks.length === 0) return { kind: 'invalid', reason: 'no_structured_block' };
  const reasoning = blocks.filter((b) => b.tag === 'reasoning');
  const actions = blocks.filter((b) => b.tag === 'tool' || b.tag === 'response');
  if (reasoning.length === 0) return { kind: 'invalid', reason: 'missing_reasoning' };
  if (actions.length === 0) return { kind: 'invalid', reason: 'missing_action' };
  if (actions.length > 1) return { kind: 'invalid', reason: 'multiple_actions' };
  const action = actions[0];
  const actionIndex = blocks.indexOf(action);
  if (!isActionImmediatelyAfterReasoning(blocks, actionIndex)) {
    const violation = { kind: 'invalid', reason: 'misordered_action' };
    if (action.tag === 'tool') {
      const probe = parseToolBody(action.body);
      if (probe.toolName) violation.toolName = probe.toolName;
    }
    return violation;
  }
  const reasoningText = blocks[actionIndex - 1].body.trim();
  if (action.tag === 'tool') {
    const parsed = parseToolBody(action.body);
    if (!parsed.ok) return { kind: 'invalid', reason: parsed.reason, toolName: parsed.toolName };
    if (knownTools && !knownTools.includes(parsed.toolName)) {
      return { kind: 'invalid', reason: 'unknown_tool', toolName: parsed.toolName };
    }
    return { kind: 'tool', name: parsed.toolName, input: parsed.input, reasoning: reasoningText };
  }
  const answer = action.body.trim();
  if (!answer) return { kind: 'invalid', reason: 'empty_response' };
  return { kind: 'response', text: answer, reasoning: reasoningText };
}

export function renderHistory(history) {
  const list = Array.isArray(history) ? history : [];
  return list
    .map((h) => {
      const role = h && h.role ? String(h.role) : 'unknown';
      const content = h && h.content != null ? String(h.content) : '';
      return `[${role}] ${content}`;
    })
    .join('\n');
}

export function buildStepPrompt(state = {}) {
  const history = renderHistory(state.history);
  const request = state.request == null ? '' : String(state.request);
  const skillBlock = state.skillBlock == null ? '' : String(state.skillBlock);
  const parts = [];
  parts.push('## Conversation History');
  parts.push(history.length ? history : '(empty)');
  parts.push('## Current Request');
  parts.push(request);
  if (skillBlock.trim()) {
    // Rendered into this step only; deliberately never appended to history.
    parts.push('## Retrieved Experience Skills');
    parts.push(skillBlock.trim());
  }
  if (state.forceConvergence) {
    parts.push(buildConvergenceNotice());
  }
  parts.push('## FORMAT REMINDER');
  parts.push('Every response MUST contain <reasoning>...</reasoning> immediately followed by exactly one <tool> or <response> block.');
  return parts.join('\n');
}

export function applyObservation(history, observation) {
  const list = Array.isArray(history) ? history.slice() : [];
  list.push({ role: 'observation', content: observation == null ? '' : String(observation) });
  return list;
}

export function shouldForceConvergence(stepIndex, maxSteps = DEFAULT_MAX_STEPS) {
  const idx = Number(stepIndex);
  const max = Number(maxSteps);
  if (!Number.isFinite(idx) || !Number.isFinite(max)) return false;
  if (max <= 0) return true;
  return idx >= max - 1;
}

export function buildConvergenceNotice() {
  return [
    '## FINAL STEP - CONVERGENCE REQUIRED',
    'This is your LAST available step. You MUST output <response> now.',
    'Do NOT call any tool. Synthesize all evidence gathered so far and provide your best answer.',
  ].join('\n');
}

export function finalizeAnswer(text) {
  const src = String(text == null ? '' : text);
  const blocks = extractBlocks(src);
  const responses = blocks.filter((b) => b.tag === 'response');
  if (responses.length > 0) {
    const t = responses[0].body.trim();
    if (t) return { text: t, fallback: false };
  }
  const stripped = src
    .replace(TAG_RE, (m, tag, body) => body)
    .replace(/<\/?[a-zA-Z]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { text: stripped, fallback: true };
}

export function createOrchestrationService(config = {}) {
  const maxSteps =
    Number.isFinite(Number(config.maxSteps)) && Number(config.maxSteps) > 0
      ? Number(config.maxSteps)
      : DEFAULT_MAX_STEPS;
  return {
    maxSteps,
    parse(text, options = {}) {
      return parseModelOutput(text, options);
    },
    buildPrompt(state = {}) {
      return buildStepPrompt({ ...state, forceConvergence: state.forceConvergence === true });
    },
    appendObservation(history, observation) {
      return applyObservation(history, observation);
    },
    shouldConverge(stepIndex) {
      return shouldForceConvergence(stepIndex, maxSteps);
    },
    convergenceNotice() {
      return buildConvergenceNotice();
    },
    finalize(text) {
      return finalizeAnswer(text);
    },
  };
}

const PROTOCOL_TEXT = [
  '## Bounded ReAct Protocol',
  'Each turn must contain <reasoning>...</reasoning> followed by exactly one <tool> or <response> block.',
  'An optional <planning>...</planning> block may precede <reasoning>, but never follow it.',
  'Inside <tool> use plain text "Action: <name>" and "Action Input: <single-line JSON>".',
  'Only one tool call per turn. Stop after </tool> or </response>.',
  'When the step budget is exhausted, converge: return <response> and do not call any tool.',
].join('\n');

function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const service = createOrchestrationService(config);

  if (typeof ctx.provide === 'function') {
    // Fiber scoped: the service disappears when the plugin fiber unloads.
    ctx.provide(SERVICE_NAME, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 900,
      text: PROTOCOL_TEXT,
    });
  }

  return service;
}

export const name = 'skemex-bounded-react-orchestration';
export const inject = ['systemPrompt'];
export { apply, PREFIX, SERVICE_NAME, SECTION_NAME, DEFAULT_MAX_STEPS, PARSE_REASONS, PROTOCOL_TEXT };
export default { name, inject, apply };