// LOCKED: false
// ggplotAgent single-task structured working memory (contextMemory extension).
//
// This plugin keeps the structured state of one ggplot2 plotting task (prompt,
// reference-image style directives, data-validation verdict, two-part plan,
// current R script, execution result, image-check feedback and debug
// iterations) and exposes it to the host in two bounded ways:
//
//   1. a dynamic system-prompt context under the `ggplotagent-workmemory/`
//      prefix, whose text callback renders the state summary at every
//      assembly (updates become visible without re-registering anything);
//   2. a second dynamic context carrying the bounded debug context
//      (plan + faulty script + execution error or visual feedback).
//
// The state is also provided as the DSH service `ggplotagentWorkMemory`
// through `ctx.provide`, so other plugins can call ctx.get(...) and read or
// update the same memory. Nothing here replaces the native prompt registry or
// the native contextMemory plugin: the plugin only contributes its own named
// contexts alongside the native ones.

const NAME = 'ggplotagent-workmemory';
const SERVICE_NAME = 'ggplotagentWorkMemory';
const SECTION_NAME = 'ggplotagent-workmemory/task-state';
const CONTEXT_NAME = 'ggplotagent-workmemory/debug-context';

const PHASES = ['intake', 'validated', 'planned', 'generated', 'executed', 'debugged', 'checked', 'done'];
const PHASE_RANK = new Map(PHASES.map((p, i) => [p, i]));

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function assertPhase(phase) {
  if (!PHASE_RANK.has(phase)) {
    throw new Error(`unknown phase: ${String(phase)}`);
  }
}

function cloneState(state) {
  return {
    version: state.version,
    phase: state.phase,
    prompt: state.prompt,
    styleDirectives: state.styleDirectives.slice(),
    dataValidation: state.dataValidation,
    plan: state.plan ? { preprocessing: state.plan.preprocessing.slice(), visualization: state.plan.visualization.slice() } : null,
    script: state.script,
    execution: state.execution ? { ok: state.execution.ok, output: state.execution.output } : null,
    visualFeedback: state.visualFeedback,
    iterations: state.iterations.map((it) => ({ ...it })),
  };
}

function createState(input = {}) {
  const prompt = input.prompt;
  if (!isNonEmptyString(prompt)) {
    throw new Error('createState requires a non-empty prompt');
  }
  const styleDirectives = input.styleDirectives === undefined ? [] : input.styleDirectives;
  if (!Array.isArray(styleDirectives) || styleDirectives.some((s) => !isNonEmptyString(s))) {
    throw new Error('styleDirectives must be an array of non-empty strings');
  }
  return {
    version: 0,
    phase: 'intake',
    prompt: prompt.trim(),
    styleDirectives: styleDirectives.map((s) => s.trim()),
    dataValidation: null,
    plan: null,
    script: null,
    execution: null,
    visualFeedback: null,
    iterations: [],
  };
}

function bump(state, phase) {
  assertPhase(phase);
  const next = cloneState(state);
  next.version = state.version + 1;
  next.phase = phase;
  return next;
}

function setDataValidation(state, verdict) {
  if (!verdict || typeof verdict !== 'object') {
    throw new Error('setDataValidation requires a verdict object');
  }
  if (typeof verdict.compatible !== 'boolean') {
    throw new Error('verdict.compatible must be a boolean');
  }
  const notes = verdict.notes === undefined ? [] : verdict.notes;
  if (!Array.isArray(notes) || notes.some((n) => !isNonEmptyString(n))) {
    throw new Error('verdict.notes must be an array of non-empty strings');
  }
  const next = bump(state, 'validated');
  next.dataValidation = { compatible: verdict.compatible, notes: notes.map((n) => n.trim()) };
  return next;
}

function setPlan(state, plan) {
  if (!plan || typeof plan !== 'object') {
    throw new Error('setPlan requires a plan object');
  }
  const pre = plan.preprocessing;
  const viz = plan.visualization;
  if (!Array.isArray(pre) || pre.length === 0 || pre.some((s) => !isNonEmptyString(s))) {
    throw new Error('plan.preprocessing must be a non-empty array of non-empty strings');
  }
  if (!Array.isArray(viz) || viz.length === 0 || viz.some((s) => !isNonEmptyString(s))) {
    throw new Error('plan.visualization must be a non-empty array of non-empty strings');
  }
  const next = bump(state, 'planned');
  next.plan = { preprocessing: pre.map((s) => s.trim()), visualization: viz.map((s) => s.trim()) };
  return next;
}

function setScript(state, script) {
  if (!isNonEmptyString(script)) {
    throw new Error('setScript requires a non-empty script string');
  }
  const next = bump(state, 'generated');
  next.script = script;
  return next;
}

function recordExecution(state, result) {
  if (!result || typeof result !== 'object') {
    throw new Error('recordExecution requires a result object');
  }
  if (typeof result.ok !== 'boolean') {
    throw new Error('result.ok must be a boolean');
  }
  const output = result.output === undefined ? '' : result.output;
  if (typeof output !== 'string') {
    throw new Error('result.output must be a string');
  }
  const next = bump(state, 'executed');
  next.execution = { ok: result.ok, output };
  return next;
}

function recordVisualFeedback(state, report) {
  if (!isNonEmptyString(report)) {
    throw new Error('recordVisualFeedback requires a non-empty report string');
  }
  const next = bump(state, 'checked');
  next.visualFeedback = report.trim();
  return next;
}

function recordIteration(state, entry) {
  if (!entry || typeof entry !== 'object') {
    throw new Error('recordIteration requires an entry object');
  }
  if (!isNonEmptyString(entry.script)) {
    throw new Error('entry.script must be a non-empty string');
  }
  const errorText = entry.errorText === undefined ? '' : entry.errorText;
  if (typeof errorText !== 'string') {
    throw new Error('entry.errorText must be a string');
  }
  const visual = entry.visualFeedback === undefined ? '' : entry.visualFeedback;
  if (typeof visual !== 'string') {
    throw new Error('entry.visualFeedback must be a string');
  }
  const next = bump(state, 'debugged');
  next.iterations = state.iterations.concat([{ script: entry.script, errorText, visualFeedback: visual }]);
  next.script = entry.script;
  return next;
}

/**
 * Build the bounded debugging context carried by the code-debugging stage:
 * the two-part plan, the faulty script and either the execution error or the
 * image-check feedback. Throws when called before the plan and script exist;
 * callers that render prompts must use {@link renderDebugContextSafely}.
 */
function buildDebugContext(state) {
  if (!state || typeof state !== 'object') {
    throw new Error('buildDebugContext requires a state object');
  }
  if (!state.plan) {
    throw new Error('cannot build debug context before a plan exists');
  }
  if (!isNonEmptyString(state.script)) {
    throw new Error('cannot build debug context before a script exists');
  }
  const lines = [];
  lines.push('## Plan (preprocessing)');
  for (const step of state.plan.preprocessing) lines.push(`- ${step}`);
  lines.push('## Plan (ggplot2 strategy)');
  for (const step of state.plan.visualization) lines.push(`- ${step}`);
  lines.push('## Faulty script');
  lines.push('```r');
  lines.push(state.script);
  lines.push('```');
  const err = state.execution && !state.execution.ok ? state.execution.output : '';
  if (err) {
    lines.push('## Execution error');
    lines.push('```');
    lines.push(err);
    lines.push('```');
  }
  if (state.visualFeedback) {
    lines.push('## Visual feedback');
    lines.push(state.visualFeedback);
  }
  if (!err && !state.visualFeedback) {
    lines.push('## Diagnostics');
    lines.push('(no execution error or visual feedback recorded yet)');
  }
  return lines.join('\n');
}

/**
 * Prompt-side wrapper: before planning/code generation (intake stage) there is
 * no debug context, so render nothing instead of throwing. A throw here would
 * abort the real host's system-prompt assembly and break the turn.
 */
function renderDebugContextSafely(state) {
  if (!state || !state.plan || !isNonEmptyString(state.script)) return '';
  return buildDebugContext(state);
}

function renderStateSection(state) {
  if (!state) {
    return 'No ggplotAgent task state has been recorded yet.';
  }
  const lines = [];
  lines.push(`phase: ${state.phase} (version ${state.version})`);
  lines.push(`user prompt: ${state.prompt}`);
  if (state.styleDirectives.length > 0) {
    lines.push('reference-image style directives:');
    for (const s of state.styleDirectives) lines.push(`- ${s}`);
  }
  if (state.dataValidation) {
    lines.push(`data validation: compatible=${state.dataValidation.compatible}`);
    for (const n of state.dataValidation.notes) lines.push(`- ${n}`);
  }
  if (state.plan) {
    lines.push('plan preprocessing:');
    for (const s of state.plan.preprocessing) lines.push(`- ${s}`);
    lines.push('plan visualization:');
    for (const s of state.plan.visualization) lines.push(`- ${s}`);
  }
  if (state.execution) {
    lines.push(`last execution ok=${state.execution.ok}`);
  }
  if (state.visualFeedback) {
    lines.push(`visual feedback: ${state.visualFeedback}`);
  }
  lines.push(`debug iterations recorded: ${state.iterations.length}`);
  return lines.join('\n');
}

function createWorkMemory() {
  let current = null;
  return {
    getState() {
      return current ? cloneState(current) : null;
    },
    setState(next) {
      if (next !== null && (typeof next !== 'object' || !PHASE_RANK.has(next.phase))) {
        throw new Error('setState requires a valid state object or null');
      }
      current = next === null ? null : cloneState(next);
      return current ? cloneState(current) : null;
    },
    reset() {
      current = null;
    },
    renderSection() {
      return renderStateSection(current);
    },
    renderDebugContext() {
      return renderDebugContextSafely(current);
    },
  };
}

/**
 * Register the working memory in a real DSH context.
 *
 * Both contributions are dynamic `systemPrompt.context` entries: the host
 * materializes contexts as a model-visible runtime snapshot on each turn, so a
 * state update is reflected in the next assembled prompt. Their texts are
 * callbacks evaluated at assembly time, never static strings.
 */
function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new Error('apply requires a DSH context');
  }
  const memory = createWorkMemory();
  const order = Number.isFinite(config.order) ? config.order : 40;

  if (ctx.systemPrompt) {
    const register = typeof ctx.systemPrompt.context === 'function'
      ? ctx.systemPrompt.context.bind(ctx.systemPrompt)
      : typeof ctx.systemPrompt.section === 'function'
        ? ctx.systemPrompt.section.bind(ctx.systemPrompt)
        : null;
    if (register) {
      register({
        name: SECTION_NAME,
        order,
        text: () => memory.renderSection(),
      });
      register({
        name: CONTEXT_NAME,
        order: order + 1,
        text: () => memory.renderDebugContext(),
      });
    }
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, memory);
  } else if (ctx.reflect && typeof ctx.reflect.provide === 'function') {
    ctx.reflect.provide(SERVICE_NAME, memory);
  }

  return memory;
}

export {
  NAME,
  SERVICE_NAME,
  SECTION_NAME,
  CONTEXT_NAME,
  PHASES,
  createState,
  setDataValidation,
  setPlan,
  setScript,
  recordExecution,
  recordVisualFeedback,
  recordIteration,
  buildDebugContext,
  renderDebugContextSafely,
  renderStateSection,
  createWorkMemory,
  apply,
};
export const name = NAME;
export const inject = ['systemPrompt'];
export default { name, inject, apply };