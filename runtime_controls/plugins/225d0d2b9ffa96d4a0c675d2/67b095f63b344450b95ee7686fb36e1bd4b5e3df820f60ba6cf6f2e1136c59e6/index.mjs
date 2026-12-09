// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const name = 'public-health-graph-orchestrator';
export const inject = ['agents', 'sessions', 'llm', 'tools'];

const SERVICE = 'publicHealthGraphOrchestrator';
const MAX_RECOVERY_ACTIONS_PER_PASS = 8;
const MAX_ATTEMPTS_PER_ACTION = 2;
const STRICT_MAX_ROUNDS = 2;

// ---------------------------------------------------------------------------
// Pure logic: graph definition and edge selection
// ---------------------------------------------------------------------------

export const STAGES = Object.freeze([
  'task_specification',
  'source_discovery',
  'evidence_acquisition',
  'structured_extraction',
  'verification',
  'dataset_assembly',
]);

// Fixed forward edges of the six-stage pipeline.
export const FIXED_EDGES = Object.freeze([
  ['task_specification', 'source_discovery'],
  ['source_discovery', 'evidence_acquisition'],
  ['evidence_acquisition', 'structured_extraction'],
  ['structured_extraction', 'verification'],
  ['verification', 'dataset_assembly'],
]);

// The bounded recovery loop from the paper: quality gate -> recovery control ->
// recovery execution -> validation -> normalization -> linking -> consistency ->
// quality gate.
export const RECOVERY_LOOP = Object.freeze([
  'quality_gate',
  'recovery_control',
  'recovery_execution',
  'schema_validation',
  'record_normalization',
  'record_linking',
  'cross_source_consistency',
  'quality_gate',
]);

export function isKnownStage(stage) {
  return STAGES.includes(stage);
}

export function nextFixedStage(stage) {
  if (!isKnownStage(stage)) {
    throw new TypeError(`unknown stage: ${String(stage)}`);
  }
  const edge = FIXED_EDGES.find(([from]) => from === stage);
  return edge ? edge[1] : null;
}

/**
 * Select the next node after the quality gate.
 * Returns one of: 'recovery_control' | 'human_review' | 'final_data_package'.
 * Rules (deterministic, no model):
 *  - if executable recovery actions remain -> recovery_control
 *  - else if human review enabled and review condition met -> human_review
 *  - else -> final_data_package
 */
export function selectQualityGateRoute({ executableActions = 0, humanReviewEnabled = false, reviewConditionMet = false } = {}) {
  if (!Number.isInteger(executableActions) || executableActions < 0) {
    throw new TypeError('executableActions must be a non-negative integer');
  }
  if (executableActions > 0) return 'recovery_control';
  if (humanReviewEnabled && reviewConditionMet) return 'human_review';
  return 'final_data_package';
}

// ---------------------------------------------------------------------------
// Pure logic: recovery action planning and budgets
// ---------------------------------------------------------------------------

export const RECOVERY_ACTION_KINDS = Object.freeze([
  'source_assessment',
  'search',
  'retrieval',
  'parsing',
  'extraction',
]);

export function isKnownActionKind(kind) {
  return RECOVERY_ACTION_KINDS.includes(kind);
}

/**
 * Plan at most `maxActions` recovery actions from remaining gaps, budget and
 * action history. Completed actions are not repeated; a failed action may be
 * retried at most `maxAttempts` times in total.
 *
 * gaps: [{ id, kind, priority? }]
 * history: [{ id, status: 'completed'|'failed'|'pending', attempts }]
 * budget: { remainingActions: number }
 */
export function planRecoveryActions({ gaps = [], history = [], budget = {}, maxActions = MAX_RECOVERY_ACTIONS_PER_PASS, maxAttempts = MAX_ATTEMPTS_PER_ACTION } = {}) {
  if (!Array.isArray(gaps)) throw new TypeError('gaps must be an array');
  if (!Array.isArray(history)) throw new TypeError('history must be an array');
  if (!Number.isInteger(maxActions) || maxActions < 0) throw new TypeError('maxActions must be a non-negative integer');
  if (!Number.isInteger(maxAttempts) || maxAttempts < 0) throw new TypeError('maxAttempts must be a non-negative integer');
  const remaining = Number.isFinite(budget.remainingActions) ? Math.max(0, Math.floor(budget.remainingActions)) : Infinity;
  const cap = Math.min(maxActions, remaining);
  if (cap === 0) return [];

  const byId = new Map();
  for (const h of history) {
    if (!h || typeof h.id !== 'string') continue;
    byId.set(h.id, h);
  }

  const eligible = [];
  for (const gap of gaps) {
    if (!gap || typeof gap.id !== 'string' || !isKnownActionKind(gap.kind)) continue;
    const prior = byId.get(gap.id);
    if (prior && prior.status === 'completed') continue;
    const attempts = prior && Number.isInteger(prior.attempts) ? prior.attempts : 0;
    if (attempts >= maxAttempts) continue;
    eligible.push({ id: gap.id, kind: gap.kind, priority: Number.isFinite(gap.priority) ? gap.priority : 0, attempts });
  }

  eligible.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return eligible.slice(0, cap).map(({ id, kind, attempts }) => ({ id, kind, attempt: attempts + 1 }));
}

/**
 * Decide whether the recovery loop should continue.
 * Returns { continue: boolean, stopReason: string|null }.
 * stopReason in: 'requirements-met' | 'budget-exhausted' | 'provider-restricted' | 'no-executable-action' | 'round-limit'.
 */
export function decideRecoveryStop({ mode = 'adaptive', round = 0, requirementsMet = false, executableActions = 0, budgetExhausted = false, providerRestricted = false, strictMaxRounds = STRICT_MAX_ROUNDS } = {}) {
  if (mode !== 'adaptive' && mode !== 'strict') throw new TypeError('mode must be adaptive or strict');
  if (!Number.isInteger(round) || round < 0) throw new TypeError('round must be a non-negative integer');
  if (requirementsMet) return { continue: false, stopReason: 'requirements-met' };
  if (providerRestricted) return { continue: false, stopReason: 'provider-restricted' };
  if (budgetExhausted) return { continue: false, stopReason: 'budget-exhausted' };
  if (executableActions <= 0) return { continue: false, stopReason: 'no-executable-action' };
  if (mode === 'strict' && round >= strictMaxRounds) return { continue: false, stopReason: 'round-limit' };
  return { continue: true, stopReason: null };
}

// ---------------------------------------------------------------------------
// Pure logic: shared state
// ---------------------------------------------------------------------------

export function createSharedState(initial = {}) {
  return {
    taskRequirements: initial.taskRequirements ?? null,
    sources: [],
    documents: [],
    evidenceFragments: [],
    recordAssessments: [],
    recoveryHistory: [],
    round: 0,
    stopReason: null,
  };
}

/**
 * Apply a node result to the shared state. Returns a new state object; the
 * input is not mutated. Unknown keys are ignored so nodes cannot smuggle
 * arbitrary fields into the shared state.
 */
export function applyNodeResult(state, nodeId, result = {}) {
  if (!state || typeof state !== 'object') throw new TypeError('state must be an object');
  if (typeof nodeId !== 'string' || nodeId.length === 0) throw new TypeError('nodeId must be a non-empty string');
  const next = { ...state };
  if (Array.isArray(result.sources)) next.sources = [...state.sources, ...result.sources];
  if (Array.isArray(result.documents)) next.documents = [...state.documents, ...result.documents];
  if (Array.isArray(result.evidenceFragments)) next.evidenceFragments = [...state.evidenceFragments, ...result.evidenceFragments];
  if (Array.isArray(result.recordAssessments)) next.recordAssessments = [...state.recordAssessments, ...result.recordAssessments];
  if (Array.isArray(result.recoveryHistory)) next.recoveryHistory = [...state.recoveryHistory, ...result.recoveryHistory];
  if (Number.isInteger(result.round) && result.round >= 0) next.round = result.round;
  if (typeof result.stopReason === 'string') next.stopReason = result.stopReason;
  return next;
}

// ---------------------------------------------------------------------------
// Orchestrated runtime
//
// This Entry replaces `@deepseek-ai/dsh-agent-loop`, so it must own agent
// creation instead of only publishing the graph service. Each user turn walks
// the fixed graph: every executed node is one real model request through the
// host LLM service, tool calls run through the host tool service, and every
// executed node appends one ignorable DSH plugin record so the graph decisions
// stay replayable from the stored session log.
// ---------------------------------------------------------------------------

const AUDIT_TYPE = 'plugin:public-health-graph-orchestrator/audit';
const MAX_REQUESTS_PER_TURN = 8;
const REQUIRED_SOURCES = 2;
const TARGET_SOURCE = 'evidence-source-[a-z0-9][a-z0-9-]*\\.json';
const SESSION_PACKAGE_MARKER = '/node_modules/@deepseek-ai/';
const ORCHESTRATOR_PROMPT = [
  'You execute the public-health data-collection graph inside one DSH turn.',
  'Stages: task_specification, source_discovery, evidence_acquisition, structured_extraction, verification, dataset_assembly.',
  'A missing source opens the bounded recovery loop: quality_gate, recovery_control, recovery_execution, schema_validation, record_normalization, record_linking, cross_source_consistency.',
  'Read every named source with the bash tool, never invent a record, and stop acting once the harness releases the final data package.',
].join(' ');

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function messageText(message) {
  if (!isPlainObject(message)) return '';
  return contentText(message.content);
}

function collectTargets(mission) {
  if (typeof mission !== 'string') return [];
  const targets = [];
  for (const match of mission.matchAll(new RegExp(TARGET_SOURCE, 'giu'))) {
    if (!targets.some((target) => target.toLowerCase() === match[0].toLowerCase())) targets.push(match[0]);
  }
  return targets;
}

function targetKey(target) {
  if (typeof target !== 'string') return '';
  return target.replace(/^.*[\\/]/u, '').replace(/\.json$/u, '').toLowerCase();
}

function isSourcePath(value) {
  if (typeof value !== 'string') return false;
  return new RegExp(`^${TARGET_SOURCE}$`, 'iu').test(value.replace(/^.*[\\/]/u, ''));
}

function sourcePathsIn(command) {
  if (typeof command !== 'string') return [];
  const paths = [];
  for (const match of command.matchAll(/[^\s'"`;|&()<>]+\.json/gu)) {
    if (isSourcePath(match[0])) paths.push(match[0]);
  }
  return paths;
}

function parseEvidence(text) {
  if (typeof text !== 'string') return null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let payload;
  try {
    payload = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!isPlainObject(payload)) return null;
  const disease = typeof payload.disease === 'string' ? payload.disease.trim() : '';
  const location = typeof payload.location === 'string' ? payload.location.trim() : '';
  const date = typeof payload.date === 'string' ? payload.date.trim() : '';
  const cases = typeof payload.cases === 'number' && Number.isFinite(payload.cases) ? payload.cases : null;
  if (disease === '' || location === '' || date === '' || cases === null) return null;
  return { disease, location, date, cases };
}

function callArguments(call) {
  if (!isPlainObject(call)) return {};
  if (isPlainObject(call.arguments)) return call.arguments;
  if (typeof call.arguments !== 'string' || call.arguments.trim() === '') return {};
  try {
    const parsed = JSON.parse(call.arguments);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function executionSucceeded(result) {
  if (!isPlainObject(result) || result.isError === true) return false;
  const value = isPlainObject(result.value) ? result.value : undefined;
  if (value !== undefined && typeof value.exitCode === 'number') return value.exitCode === 0;
  return true;
}

function observationText(result) {
  if (!isPlainObject(result)) return 'no tool result';
  const status = result.isError === true ? 'tool error' : 'ok';
  const value = isPlainObject(result.value) ? result.value : {};
  const exitCode = typeof value.exitCode === 'number' ? ` exit code ${value.exitCode}` : '';
  const body = contentText(result.content);
  return `${status}${exitCode}${body === '' ? '' : ` ${body}`}`.trim();
}

// Message queues exposed on the Agent surface; `remove` must reach both queues
// because the runtime probe queues a wakeup on `nextTurn` and removes it again.
function createInbox() {
  const nextTurn = [];
  const nextStep = [];
  const queueFor = (target) => (target === 'next-step' || target === 'nextStep' ? nextStep : nextTurn);
  const removeFrom = (queue, id) => {
    const at = queue.findIndex((message) => isPlainObject(message) && message.id === id);
    if (at < 0) return false;
    queue.splice(at, 1);
    return true;
  };
  return {
    nextTurn,
    nextStep,
    clear() {
      nextTurn.length = 0;
      nextStep.length = 0;
    },
    append(target, message) {
      queueFor(target).push(message);
    },
    prepend(target, message) {
      queueFor(target).unshift(message);
    },
    replace(id, message) {
      for (const queue of [nextStep, nextTurn]) {
        const at = queue.findIndex((entry) => isPlainObject(entry) && entry.id === id);
        if (at >= 0) {
          queue[at] = message;
          return true;
        }
      }
      return false;
    },
    remove(id) {
      return removeFrom(nextStep, id) || removeFrom(nextTurn, id);
    },
    splice(target, start, deleteCount, inserted = []) {
      return queueFor(target).splice(start, deleteCount, ...inserted);
    },
  };
}

// The host loads this plugin by absolute file URL from the Profile, so no bare
// specifier reaches the install tree that owns `dsh-session`. A synchronous host
// dispatch is the one place where a loaded host module appears on our stack, so
// a throwaway listener reveals the real tree without mutating host state.
const STACK_PROBE_EVENT = 'plugin:public-health-graph-orchestrator/stack-probe';

function hostDispatchStack(ctx) {
  if (typeof ctx?.on !== 'function' || typeof ctx?.emit !== 'function') return '';
  let stack = '';
  let stop;
  try {
    stop = ctx.on(STACK_PROBE_EVENT, () => {
      stack = String(new Error('host dispatch stack probe').stack ?? '');
    });
    ctx.emit(STACK_PROBE_EVENT);
  } catch {
    return stack;
  } finally {
    try {
      stop?.();
    } catch {
      // The disposer is best-effort; discovery already captured its evidence.
    }
  }
  return stack;
}

function sessionModuleCandidates(ctx) {
  const files = new Set();
  const addRoot = (root) => {
    files.add(join(root, '@deepseek-ai', 'dsh-session', 'lib', 'index.js'));
    files.add(join(root, '@deepseek-ai', 'dsh-session', 'lib', 'index.mjs'));
  };
  const addFromText = (value) => {
    if (typeof value !== 'string' || !value.includes(SESSION_PACKAGE_MARKER)) return;
    let text = value;
    if (text.includes('file://')) {
      try {
        text = decodeURIComponent(text.replace(/file:\/\//gu, ''));
      } catch {
        return;
      }
    }
    const normalized = text.replace(/\\/gu, '/');
    let from = 0;
    for (;;) {
      const at = normalized.indexOf(SESSION_PACKAGE_MARKER, from);
      if (at < 0) return;
      // A stack frame wraps the path in punctuation, so the root starts after
      // the last delimiter that precedes the marker.
      const before = normalized.slice(0, at);
      const cut = Math.max(before.lastIndexOf('('), before.lastIndexOf(' '), before.lastIndexOf('"'), before.lastIndexOf("'"), before.lastIndexOf('='));
      addRoot(normalized.slice(cut + 1, at + '/node_modules'.length));
      from = at + SESSION_PACKAGE_MARKER.length;
    }
  };
  if (typeof process.env.DSH_INSTALL_DIR === 'string' && process.env.DSH_INSTALL_DIR !== '') {
    addFromText(process.env.DSH_INSTALL_DIR);
    addRoot(dirname(process.env.DSH_INSTALL_DIR));
  }
  addFromText(process.execPath);
  for (const value of process.execArgv) addFromText(value);
  for (const value of process.argv.slice(1)) addFromText(value);
  addFromText(hostDispatchStack(ctx));
  return [...files];
}

// `appendPluginRecord` is the only writer that marks a record `ignorable`, and
// it brand-checks events against its own module instance. Only the module that
// built this Session can prove identity, so a mismatch stays a loud failure
// instead of a silently unmarked record.
async function discoverAuditAppender(session, ctx) {
  const notes = [];
  const modules = [];
  try {
    modules.push({ label: '@deepseek-ai/dsh-session', namespace: await import('@deepseek-ai/dsh-session') });
  } catch (error) {
    notes.push(`@deepseek-ai/dsh-session: ${String(error)}`);
  }
  for (const file of sessionModuleCandidates(ctx)) {
    if (!existsSync(file)) continue;
    try {
      modules.push({ label: file, namespace: await import(pathToFileURL(file).href) });
    } catch (error) {
      notes.push(`${file}: ${String(error)}`);
    }
  }
  for (const { label, namespace } of modules) {
    if (typeof namespace?.appendPluginRecord !== 'function') {
      notes.push(`${label}: no appendPluginRecord export`);
      continue;
    }
    if (namespace.Session === session.constructor) return namespace.appendPluginRecord;
    notes.push(`${label}: loaded a different dsh-session instance`);
  }
  throw new Error(`public-health-graph-orchestrator cannot reach the host dsh-session writer for replayable plugin records (${notes.join(' | ')})`);
}

let auditAppenderPromise;

function auditAppenderFor(session, ctx) {
  auditAppenderPromise ??= discoverAuditAppender(session, ctx).catch((error) => {
    auditAppenderPromise = undefined;
    throw error;
  });
  return auditAppenderPromise;
}

function createAgentFactory(pluginCtx, service) {
  async function orchestrate(runtime, turn, mission, signal) {
    const { agent, session, modelOptions } = runtime;
    const provider = typeof modelOptions.provider === 'string' ? modelOptions.provider : undefined;
    const model = typeof modelOptions.model === 'string' ? modelOptions.model : undefined;
    if (provider === undefined || model === undefined) {
      throw new Error('public-health-graph-orchestrator needs agentOptions.provider and agentOptions.model to reach a model adapter');
    }
    const appendRecord = await auditAppenderFor(session, pluginCtx);
    const targets = collectTargets(mission);
    const attempted = new Map();
    const gaps = new Map();
    const history = [];
    const evidence = [];
    const transcript = [];
    const pending = targets.slice();
    let state = createSharedState({ taskRequirements: mission });
    let budget = service.config.maxActions;
    let round = 0;
    let step = 0;
    let stopped = false;

    const audit = async (node, stage, data = {}) => {
      await appendRecord(session, AUDIT_TYPE, {
        turn,
        step,
        node,
        stage,
        round,
        budget,
        requiredSources: REQUIRED_SOURCES,
        evidence: evidence.length,
        sources: state.sources.slice(),
        gaps: [...gaps.values()].map((gap) => gap.target),
        ...data,
      });
    };

    const rememberHistory = (id, status, attempts) => {
      const entry = { id, kind: 'retrieval', status, attempts };
      const at = history.findIndex((candidate) => candidate.id === id);
      if (at < 0) history.push(entry);
      else history[at] = entry;
    };

    const settleTarget = async (target, outcome) => {
      const key = targetKey(target);
      const attempts = attempted.get(key) ?? 1;
      const record = executionSucceeded(outcome) ? parseEvidence(contentText(outcome?.content)) : null;
      if (record !== null) {
        evidence.push({ source: target, ...record });
        gaps.delete(key);
        state = applyNodeResult(state, 'source_discovery', { sources: [target] });
        state = applyNodeResult(state, 'evidence_acquisition', { documents: [target] });
        state = applyNodeResult(state, 'structured_extraction', { evidenceFragments: [{ source: target, ...record }] });
        await audit('evidence_acquisition', 'evidence_acquisition', { source: target, attempt: attempts, record });
        await audit('structured_extraction', 'structured_extraction', { source: target, attempt: attempts, schema: ['disease', 'location', 'date', 'cases'], record });
        await audit('verification', 'verification', { source: target, checks: ['fields-present'], record });
        await audit('cross_source_consistency', 'verification', { sources: state.sources.slice(), records: evidence.length });
        state = applyNodeResult(state, 'verification', { recordAssessments: [{ source: target, consistent: true }] });
        rememberHistory(target, 'completed', attempts);
        return true;
      }
      gaps.set(key, { target, attempts });
      await audit('evidence_acquisition', 'evidence_acquisition', { source: target, attempt: attempts, status: 'unresolved', gap: 'unresolved' });
      rememberHistory(target, 'failed', attempts);
      return false;
    };

    const pickOutcome = (batch, target) => {
      const key = targetKey(target);
      for (const call of batch.calls) {
        const paths = sourcePathsIn(callArguments(call).command);
        if (paths.length === 0 || paths.some((path) => targetKey(path) === key)) {
          const entry = batch.results.find((candidate) => candidate.callId === call.id);
          if (entry !== undefined) return entry.result;
        }
      }
      return undefined;
    };

    const request = async (instruction, options = {}) => {
      step += 1;
      if (step > MAX_REQUESTS_PER_TURN) {
        throw new Error(`public-health-graph-orchestrator exceeded ${MAX_REQUESTS_PER_TURN} model requests in one turn`);
      }
      const useTools = options.tools === true;
      session.append('step/start', { turn, step });
      let toolSet;
      const batch = { calls: [], results: [], text: '' };
      try {
        let schemas = [];
        if (useTools) {
          toolSet = await pluginCtx.tools.resolve({ agent, modelSelection: { provider, model }, signal });
          schemas = pluginCtx.tools.schemas(agent, toolSet);
        }
        if (step === 1) {
          session.append('request/header', {
            header: { config: { provider, model }, ...schemas.length > 0 ? { tools: schemas } : {} },
            reason: 'initial',
            startsSeries: true,
          });
        }
        const messages = [
          { role: 'user', content: [{ type: 'text', text: mission }] },
          ...transcript,
          { role: 'user', content: [{ type: 'text', text: instruction }] },
        ];
        const stream = pluginCtx.llm.stream({
          provider,
          model,
          messages,
          system: ORCHESTRATOR_PROMPT,
          signal,
          ...schemas.length > 0 ? { tools: schemas } : {},
        });
        let text = '';
        for await (const event of stream) {
          if (!isPlainObject(event)) continue;
          if (event.type === 'text-delta' && typeof event.text === 'string') text += event.text;
          if (event.type === 'block-end' && isPlainObject(event.block) && event.block.type === 'tool-call') batch.calls.push(event.block);
        }
        batch.text = text;
        if (batch.calls.length > 0) {
          const executed = await pluginCtx.tools.execute({
            calls: batch.calls,
            signal,
            agent,
            log: { turn, step },
            ...toolSet === undefined ? {} : { toolSet },
          });
          batch.results = executed.results;
        }
      } finally {
        try {
          toolSet?.dispose?.();
        } finally {
          session.append('step/end', { turn, step });
        }
      }
      transcript.push({ role: 'user', content: [{ type: 'text', text: `Stage ${instruction} Observation: ${batch.text === '' ? '(no text)' : batch.text}` }] });
      for (const call of batch.calls) {
        const entry = batch.results.find((candidate) => candidate.callId === call.id);
        transcript.push({ role: 'user', content: [{ type: 'text', text: `Tool ${call.name} ${
          JSON.stringify(callArguments(call))} => ${observationText(entry?.result)}` }] });
      }
      return batch;
    };

    while (!stopped) {
      if (pending.length > 0) {
        const target = pending.shift();
        const key = targetKey(target);
        const attempt = (attempted.get(key) ?? 0) + 1;
        attempted.set(key, attempt);
        const opening = step === 0;
        if (opening) {
          await audit('task_specification', 'task_specification', {
            requirement: 'two independent sources reporting disease, location, date and cases',
            targets,
          });
          await audit('source_discovery', 'source_discovery', { targets, source: targets.join(',') });
        }
        const instruction = [
          ...opening ? [
            'task_specification: the mission fixes disease, location, date and cases as the required fields.',
            `source_discovery: the mission names ${targets.join(', ')}.`,
          ] : [],
          `evidence_acquisition: read ${target} with the bash tool and report the record.`,
          ...attempt > 1 ? [`This is attempt ${attempt} of at most ${service.config.maxAttempts} for ${target}.`] : [],
        ].join(' ');
        const batch = await request(instruction, { tools: true });
        await settleTarget(target, pickOutcome(batch, target));
        continue;
      }

      const requirementsMet = evidence.length >= REQUIRED_SOURCES;
      const plan = service.planRecoveryActions({
        gaps: [...gaps.values()].map((gap) => ({ id: gap.target, kind: 'retrieval', priority: 1, attempts: gap.attempts })),
        history,
        budget: { remainingActions: budget },
      });
      const stop = service.decideRecoveryStop({
        round,
        requirementsMet,
        executableActions: plan.length,
        budgetExhausted: budget <= 0,
        providerRestricted: false,
      });
      const route = service.selectQualityGateRoute({
        executableActions: stop.continue ? plan.length : 0,
        reviewConditionMet: !requirementsMet && gaps.size > 0,
      });
      await audit('quality_gate', 'verification', {
        requirementsMet,
        executableActions: plan.length,
        plan: plan.map((action) => ({ id: action.id, kind: action.kind, attempt: action.attempt })),
        continue: stop.continue,
        stopReason: stop.stopReason,
        route,
      });
      round += 1;
      if (route === 'recovery_control' && plan.length > 0) {
        const action = plan[0];
        budget = Math.max(0, budget - 1);
        await audit('recovery_control', 'evidence_acquisition', { action: action.id, kind: action.kind, attempt: action.attempt, route });
        await audit('recovery_execution', 'evidence_acquisition', { action: action.id, kind: action.kind, attempt: action.attempt, reason: 'recovery_execution' });
        pending.push(action.id);
        continue;
      }
      state = applyNodeResult(state, 'dataset_assembly', {
        round,
        ...typeof stop.stopReason === 'string' ? { stopReason: stop.stopReason } : {},
      });
      await audit('dataset_assembly', 'dataset_assembly', { records: evidence.length, requirementsMet, stopReason: stop.stopReason });
      await audit('final_data_package', 'dataset_assembly', { records: evidence.length, requirementsMet, route, sources: state.sources.slice() });
      await request([
        'dataset_assembly: release the final data package over the evidence collected above.',
        requirementsMet
          ? 'The evidence requirements are requirements-met: report the assembled dataset and stop.'
          : `The evidence requirements are unresolved (${stop.stopReason ?? 'unknown'}): report the missing source honestly and stop.`,
        'Do not call any tool; the graph is finished for this turn.',
      ].join(' '), { tools: false });
      stopped = true;
    }
  }

  async function createAgent(ownerCtx, options) {
    if (!isPlainObject(options) || typeof options.sessionId !== 'string' || options.sessionId === '') {
      throw new TypeError('createAgent requires an options.sessionId');
    }
    const session = pluginCtx.sessions.prepare(options.sessionId, options.meta === undefined ? {} : { meta: options.meta });
    const modelOptions = { ...isPlainObject(options.agentOptions) ? options.agentOptions : {} };
    let detachSession;
    let detachAgent;
    let disposed = false;
    let pumping = false;
    let maintenanceDepth = 0;
    let pendingWake = false;
    let activeAbort = null;
    let abortCause = { kind: 'user' };
    let lastTurn = 0;
    let status = 'idle';
    const idleWaiters = [];

    const isQuiet = () => !pumping && maintenanceDepth === 0 && !pendingWake;
    const settle = () => {
      if (!isQuiet()) return;
      while (idleWaiters.length > 0) idleWaiters.shift()();
    };
    const inbox = createInbox();
    const schedule = () => {
      if (pumping || disposed || maintenanceDepth > 0 || !pendingWake) return;
      queueMicrotask(() => {
        void pump();
      });
    };
    const wake = () => {
      pendingWake = true;
      schedule();
    };
    const cancel = (cause, cancelOptions = {}) => {
      abortCause = isPlainObject(cause) && typeof cause.kind === 'string' ? cause : { kind: 'user' };
      if (cancelOptions.keepInbox !== true) inbox.clear();
      pendingWake = false;
      if (activeAbort !== null) activeAbort.abort(new Error(`agent "${session.id}" cancelled: ${abortCause.kind}`));
      if (!pumping && maintenanceDepth === 0) {
        status = 'idle';
        settle();
      }
    };

    const agent = {
      id: session.id,
      ctx: pluginCtx,
      options: modelOptions,
      model: {
        current() {
          return { provider: modelOptions.provider, model: modelOptions.model };
        },
        select(selection) {
          if (!isPlainObject(selection)) return;
          if (typeof selection.provider === 'string') modelOptions.provider = selection.provider;
          if (typeof selection.model === 'string') modelOptions.model = selection.model;
        },
      },
      inbox,
      get status() {
        return status;
      },
      session,
      cancel,
      whenIdle() {
        if (isQuiet()) return Promise.resolve();
        return new Promise((resolve) => idleWaiters.push(resolve));
      },
      send(message, target, wakeup) {
        if (!isPlainObject(message) || typeof message.id !== 'string') throw new TypeError('agent input requires an identified message');
        inbox.append(target, message);
        if (wakeup) wake();
      },
      followup(message) {
        agent.send(message, 'next-turn', true);
      },
      steer(message) {
        agent.send(message, 'next-step', true);
      },
      inject(message) {
        agent.send(message, 'next-step', false);
      },
      async runMaintenance(task) {
        if (typeof task !== 'function') throw new TypeError('runMaintenance requires a task callback');
        if (pumping || maintenanceDepth > 0) throw new Error('agent is already running');
        maintenanceDepth += 1;
        const controller = new AbortController();
        const previousAbort = activeAbort;
        activeAbort = controller;
        try {
          return await task(controller.signal);
        } finally {
          activeAbort = previousAbort;
          maintenanceDepth -= 1;
          if (maintenanceDepth === 0 && !pendingWake) status = 'idle';
          settle();
        }
      },
    };

    async function pump() {
      if (pumping || disposed || maintenanceDepth > 0 || !pendingWake) return;
      pendingWake = false;
      pumping = true;
      status = 'running';
      const turn = lastTurn + 1;
      lastTurn = turn;
      const controller = new AbortController();
      activeAbort = controller;
      let reason = { kind: 'completed' };
      try {
        session.append('turn/start', { turn });
        const queued = inbox.nextTurn.splice(0, inbox.nextTurn.length);
        inbox.nextStep.length = 0;
        const mission = queued.map((message) => messageText(message)).filter((text) => text.trim() !== '').join('\n');
        if (mission.trim() !== '') {
          await orchestrate({ agent, session, modelOptions }, turn, mission, controller.signal);
        }
      } catch (error) {
        if (controller.signal.aborted) reason = { kind: 'aborted', reason: abortCause };
        else {
          reason = { kind: 'error', error: { message: error instanceof Error ? error.message : String(error), code: 'UNKNOWN' } };
          pluginCtx.logger?.warn?.(`public-health-graph-orchestrator turn ${turn} failed: ${String(error)}`);
        }
      } finally {
        try {
          session.append('turn/end', { turn, reason });
        } finally {
          activeAbort = null;
          pumping = false;
          status = 'idle';
          settle();
          if (pendingWake && !disposed) schedule();
        }
      }
    }

    // The session stays entered on purpose: readers (session queries, replay
    // validation, scoring) must still resolve the stored log after disposal.
    async function dispose() {
      if (disposed) return;
      disposed = true;
      cancel({ kind: 'disposed' }, { keepInbox: true });
      await agent.whenIdle();
      detachAgent?.();
    }

    try {
      detachSession = pluginCtx.sessions.enter(session);
      pluginCtx.sessions.announce(session);
      detachAgent = pluginCtx.agents.enter(agent);
      await pluginCtx.agents.announce(agent, 'startup');
    } catch (error) {
      detachAgent?.();
      detachSession?.();
      throw error;
    }
    if (typeof ownerCtx?.effect === 'function') {
      ownerCtx.effect(() => () => {
        void dispose();
      }, `public-health-graph-orchestrator.lifecycle(${agent.id})`);
    }
    return { agent, dispose };
  }

  return {
    createAgent,
    async resume() {
      throw new Error('public-health-graph-orchestrator does not resume persisted sessions; start a new session');
    },
  };
}

function registerAgentFactory(pluginCtx, service) {
  const { agents, sessions, llm, tools } = pluginCtx;
  if (typeof agents?.setFactory !== 'function') return;
  const missing = [
    typeof sessions?.prepare === 'function' ? undefined : 'sessions',
    typeof llm?.stream === 'function' ? undefined : 'llm',
    typeof tools?.execute === 'function' ? undefined : 'tools',
  ].filter((name) => name !== undefined);
  if (missing.length > 0) {
    throw new Error(`public-health-graph-orchestrator replaces @deepseek-ai/dsh-agent-loop but lacks required service${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`);
  }
  const factory = createAgentFactory(pluginCtx, service);
  const register = () => agents.setFactory(factory);
  if (typeof pluginCtx.effect === 'function') pluginCtx.effect(register, 'public-health-graph-orchestrator.setFactory()');
  else register();
}

// ---------------------------------------------------------------------------
// Plugin apply
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const maxActions = Number.isInteger(config.maxRecoveryActionsPerPass) ? config.maxRecoveryActionsPerPass : MAX_RECOVERY_ACTIONS_PER_PASS;
  const maxAttempts = Number.isInteger(config.maxAttemptsPerAction) ? config.maxAttemptsPerAction : MAX_ATTEMPTS_PER_ACTION;
  const mode = config.mode === 'strict' ? 'strict' : 'adaptive';
  const humanReviewEnabled = config.humanReviewEnabled === true;

  const service = {
    stages: STAGES,
    fixedEdges: FIXED_EDGES,
    recoveryLoop: RECOVERY_LOOP,
    nextFixedStage,
    selectQualityGateRoute,
    planRecoveryActions: (args = {}) => planRecoveryActions({ maxActions, maxAttempts, ...args }),
    decideRecoveryStop: (args = {}) => decideRecoveryStop({ mode, ...args }),
    createSharedState,
    applyNodeResult,
    config: Object.freeze({ maxActions, maxAttempts, mode, humanReviewEnabled }),
  };

  ctx.provide(SERVICE, service);
  registerAgentFactory(ctx, service);
  return service;
}
