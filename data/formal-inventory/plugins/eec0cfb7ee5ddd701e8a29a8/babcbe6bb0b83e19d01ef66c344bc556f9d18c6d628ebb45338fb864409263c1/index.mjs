// LOCKED: false
// LOCKED: false
// LOCKED: false
/**
 * BioChatter-style reflexion model chain for DSH.
 *
 * Paper (Supplementary Methods, "Model Chaining and Reflexion"): a primary
 * model drafts, an independently prompted correcting agent checks the draft
 * for factual errors, and the chain either asks the primary to correct its
 * output or forwards the correction to the user. Chains must be tightly
 * controlled because behaviour becomes unpredictable as links grow, and each
 * use case must be validated by domain experts.
 *
 * Adaptation (not a reproduction of the paper): the chain is compiled from a
 * small validated graph (primary -> optional tool -> critic, plus one bounded
 * critic -> primary revise back-edge) and executed inside a real DSH
 * AgentFactory so that the chain decides the real model calls of a user turn.
 * Model access goes through the host `llm` service; no external API is used.
 */
import { randomUUID } from 'node:crypto';

export const name = 'biochatter-reflexion-chain';
export const inject = ['systemPrompt', 'agents', 'sessions', 'llm'];

const SERVICE_KEY = 'biochatterReflexionChain';
const SECTION_NAME = 'biochatter-reflexion-chain/state';
const ROLES = new Set(['primary', 'critic', 'tool']);
const ACTIONS = new Set(['accept', 'revise', 'forward']);
const WHEN = new Set(['accept', 'revise', 'forward']);

const PRIMARY_INSTRUCTION =
  'You are the primary model in a reflexion chain. Draft the best evidence-grounded answer to the user task. State uncertainty explicitly and do not invent citations.';
const CRITIC_INSTRUCTION = [
  'You are the independent critic in a reflexion chain.',
  'Independently verify every factual claim in this draft and report only evidence-backed errors.',
  'Return exactly these lines:',
  'VERDICT: OK or ERROR',
  'ACTION: accept, revise, or forward',
  'ISSUE: one concrete unsupported claim or none',
  'When ACTION is forward, add CORRECTION: the corrected answer.',
].join('\n');
const REWRITE_INSTRUCTION =
  'You are the primary model again. Rewrite the draft so that it addresses the critic correction, preserves supported claims, and keeps the requested answer format.';

const DEFAULT_GRAPH = () => ({
  nodes: [
    { id: 'p', role: 'primary' },
    { id: 'c', role: 'critic' },
  ],
  edges: [
    { from: 'p', to: 'c', when: 'accept' },
    { from: 'c', to: 'p', when: 'revise' },
  ],
});

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNonNegativeInt(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return value;
}

/** Parse "VERDICT/ACTION/ISSUE" critic output; deterministic and model-agnostic. */
export function parseCritique(text) {
  const source = typeof text === 'string' ? text : '';
  const verdictMatch = /VERDICT\s*:\s*(OK|ERROR)\b/i.exec(source);
  const actionMatch = /ACTION\s*:\s*(ACCEPT|REVISE|FORWARD)\b/i.exec(source);
  const issueMatch = /ISSUE\s*:\s*([^\n]+)/i.exec(source);
  const correctionMatch = /CORRECTION\s*:\s*([\s\S]+)$/i.exec(source);
  const verdict = verdictMatch ? verdictMatch[1].toLowerCase() : 'error';
  const action = actionMatch
    ? actionMatch[1].toLowerCase()
    : verdict === 'ok'
      ? 'accept'
      : 'revise';
  const issue = issueMatch ? issueMatch[1].trim() : source.trim() || null;
  const correction = correctionMatch ? correctionMatch[1].trim() : null;
  return { verdict, action, issue, text: correction };
}

function normalizeCritique(value) {
  if (!isPlainObject(value)) {
    throw new TypeError('critic handler must return an object');
  }
  const verdict = value.verdict === 'ok' ? 'ok' : 'error';
  let action = value.action;
  if (!ACTIONS.has(action)) action = verdict === 'ok' ? 'accept' : 'revise';
  return {
    ...value,
    verdict,
    action,
    issue: typeof value.issue === 'string' ? value.issue : null,
    text: typeof value.text === 'string' ? value.text : null,
  };
}

/**
 * Validate a chain graph definition. Pure function, no side effects.
 * Returns { ok, errors, warnings, order } where order is a deterministic
 * breadth-first order of node ids from the primary.
 *
 * A `when: "revise"` critic -> primary edge is the declared, budget-bounded
 * revision loop and is therefore excluded from the actionless-cycle test.
 * Every actionless cycle is rejected. Unreachable nodes are warnings.
 */
export function validateChain(graph) {
  const errors = [];
  const warnings = [];
  if (!isPlainObject(graph)) {
    return { ok: false, errors: ['graph must be an object'], warnings, order: [] };
  }
  const nodes = graph.nodes;
  const edges = graph.edges;
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return { ok: false, errors: ['graph.nodes must be a non-empty array'], warnings, order: [] };
  }
  if (!Array.isArray(edges)) {
    return { ok: false, errors: ['graph.edges must be an array'], warnings, order: [] };
  }

  const ids = new Set();
  const byId = new Map();
  const index = new Map();
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (!isPlainObject(node)) {
      errors.push(`nodes[${i}] must be an object`);
      continue;
    }
    if (typeof node.id !== 'string' || node.id.trim() === '') {
      errors.push(`nodes[${i}].id must be a non-empty string`);
      continue;
    }
    if (ids.has(node.id)) {
      errors.push(`duplicate node id: ${node.id}`);
      continue;
    }
    if (!ROLES.has(node.role)) {
      errors.push(`node ${node.id} has invalid role: ${String(node.role)}`);
      continue;
    }
    ids.add(node.id);
    index.set(node.id, i);
    byId.set(node.id, node);
  }

  const forward = new Map();
  for (const id of ids) forward.set(id, []);
  const validEdges = [];
  for (let i = 0; i < edges.length; i += 1) {
    const edge = edges[i];
    if (!isPlainObject(edge)) {
      errors.push(`edges[${i}] must be an object`);
      continue;
    }
    if (typeof edge.from !== 'string' || !ids.has(edge.from)) {
      errors.push(`edges[${i}] has unknown node: ${String(edge.from)}`);
      continue;
    }
    if (typeof edge.to !== 'string' || !ids.has(edge.to)) {
      errors.push(`edges[${i}] has unknown node: ${String(edge.to)}`);
      continue;
    }
    if (edge.when !== undefined && !WHEN.has(edge.when)) {
      errors.push(`edges[${i}].when must be one of accept, revise, forward`);
      continue;
    }
    if (edge.when === 'revise') {
      if (byId.get(edge.from)?.role !== 'critic' || byId.get(edge.to)?.role !== 'primary') {
        errors.push(`revise edge ${edge.from}->${edge.to} must go from critic to primary`);
        continue;
      }
    } else {
      forward.get(edge.from).push(edge.to);
    }
    validEdges.push(edge);
  }

  const primaries = [...ids].filter((id) => byId.get(id).role === 'primary');
  if (primaries.length !== 1) {
    errors.push(
      primaries.length === 0
        ? 'graph must contain a primary node'
        : 'graph must contain exactly one primary node',
    );
  }

  // Actionless cycle detection on the forward (non-revise) edges.
  const state = new Map();
  let cycleFound = false;
  const visit = (id) => {
    const current = state.get(id) ?? 0;
    if (current === 1) {
      cycleFound = true;
      return;
    }
    if (current === 2) return;
    state.set(id, 1);
    for (const next of forward.get(id) ?? []) visit(next);
    state.set(id, 2);
  };
  for (const id of ids) {
    if (!state.has(id)) visit(id);
    if (cycleFound) break;
  }
  if (cycleFound) {
    errors.push('graph contains an unbounded cycle; only a critic->primary revise edge may loop');
  }

  // Deterministic order: breadth-first from the primary following node order.
  let order = [];
  const primaryId = primaries[0];
  if (primaryId !== undefined && !cycleFound) {
    const seen = new Set();
    const queue = [primaryId];
    seen.add(primaryId);
    while (queue.length > 0) {
      const id = queue.shift();
      order.push(id);
      const outgoing = [...(forward.get(id) ?? [])].sort((a, b) => index.get(a) - index.get(b));
      for (const next of outgoing) {
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    for (const id of ids) {
      if (!seen.has(id)) {
        warnings.push(`unreachable node: ${id}`);
        order.push(id);
      }
    }
  } else if (cycleFound) {
    order = [];
  } else {
    order = [...ids];
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    order,
    primaryId: primaryId ?? null,
    edges: validEdges,
  };
}

/**
 * Compile a validated graph plus explicit budgets into an executable plan.
 * Invalid graphs and invalid budgets throw rather than silently degrading.
 */
export function compileChain(graph, options = {}) {
  const validation = validateChain(graph);
  if (!validation.ok) {
    throw new Error(`invalid chain graph: ${validation.errors.join('; ')}`);
  }
  const maxSteps = assertNonNegativeInt(options.maxSteps ?? 12, 'maxSteps');
  const maxRevisions = assertNonNegativeInt(options.maxRevisions ?? 2, 'maxRevisions');
  if (maxSteps === 0) throw new TypeError('maxSteps must be a positive integer');
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const order = validation.order.filter((id) => nodes.has(id));
  const primaryId = order.find((id) => nodes.get(id).role === 'primary');
  const criticId = order.find((id) => nodes.get(id).role === 'critic') ?? null;
  const toolId = order.find((id) => nodes.get(id).role === 'tool') ?? null;
  return {
    primaryId,
    criticId,
    toolId,
    order,
    edges: graph.edges.map((edge) => ({ ...edge })),
    maxSteps,
    maxRevisions,
  };
}

/**
 * Execute one bounded reflexion chain with caller-injected handlers.
 * Handlers: primary({prompt, revision, plan, critique, draft}), critic({prompt,
 * draft, revision, plan}), optional tool({prompt, draft, plan}). They may return
 * values or promises. The critic verdict/action is the only thing that decides
 * whether the primary runs again, whether the correction is forwarded, or
 * whether the chain stops. On a revision the primary receives both the
 * original draft and the critic correction so the rewrite is grounded.
 */
export async function runChain(plan, prompt, handlers = {}) {
  if (!isPlainObject(plan) || typeof plan.primaryId !== 'string' || !Array.isArray(plan.order)) {
    throw new TypeError('runChain requires a plan produced by compileChain');
  }
  if (!isPlainObject(handlers) || typeof handlers.primary !== 'function') {
    throw new TypeError('handlers.primary must be a function');
  }
  if (typeof handlers.critic !== 'function') {
    throw new TypeError('handlers.critic must be a function');
  }
  const maxSteps = assertNonNegativeInt(plan.maxSteps, 'plan.maxSteps');
  const maxRevisions = assertNonNegativeInt(plan.maxRevisions, 'plan.maxRevisions');
  const trace = [];
  let steps = 0;
  let revisions = 0;
  let revision = 0;
  let draft = null;
  let critique = null;
  let outcome = 'incomplete';
  let finalText = null;
  let toolRun = false;

  while (true) {
    if (steps >= maxSteps) {
      outcome = 'step-budget-exhausted';
      finalText = draft && typeof draft.text === 'string' ? draft.text : null;
      break;
    }
    steps += 1;
    draft = await handlers.primary({ prompt, revision, plan, critique, draft });
    if (typeof draft === 'string') draft = { text: draft };
    if (!isPlainObject(draft)) throw new TypeError('primary handler must return a string or an object');
    if (typeof draft.text !== 'string') draft = { ...draft, text: String(draft.text ?? '') };
    trace.push({ role: 'primary', step: steps, revision, nodeId: plan.primaryId, text: draft.text });

    if (plan.toolId !== null && !toolRun) {
      if (steps >= maxSteps) {
        outcome = 'step-budget-exhausted';
        finalText = draft.text;
        break;
      }
      steps += 1;
      if (typeof handlers.tool === 'function') {
        const toolResult = await handlers.tool({ prompt, draft, plan });
        const evidence =
          isPlainObject(toolResult) && 'evidence' in toolResult ? toolResult.evidence : toolResult;
        draft = { ...draft, evidence };
        trace.push({ role: 'tool', step: steps, nodeId: plan.toolId, evidence });
      } else {
        trace.push({ role: 'tool', step: steps, nodeId: plan.toolId, skipped: true });
      }
      toolRun = true;
    }

    if (steps >= maxSteps) {
      outcome = 'step-budget-exhausted';
      finalText = draft.text;
      break;
    }
    steps += 1;
    critique = normalizeCritique(await handlers.critic({ prompt, draft, revision, plan }));
    trace.push({
      role: 'critic',
      step: steps,
      revision,
      nodeId: plan.criticId,
      verdict: critique.verdict,
      action: critique.action,
      issue: critique.issue,
      text: critique.text,
    });

    if (critique.action === 'accept') {
      outcome = 'accepted';
      finalText = draft.text;
      break;
    }
    if (critique.action === 'forward') {
      outcome = 'forwarded';
      finalText = critique.text || critique.issue || draft.text;
      break;
    }
    if (revisions >= maxRevisions) {
      outcome = 'revision-budget-exhausted';
      finalText = draft.text;
      break;
    }
    if (steps >= maxSteps) {
      outcome = 'step-budget-exhausted';
      finalText = draft.text;
      break;
    }
    revisions += 1;
    revision += 1;
    // Keep `draft` and `critique` so the rewrite receives the original draft
    // and the critic correction on the next primary invocation.
  }

  return {
    outcome,
    finalText,
    revisions,
    steps,
    trace,
    lastCritique: critique,
    repeatedCritiques: countRepeatedCritiques(trace),
  };
}

/** Detect repeated identical critic verdicts on a real trace. */
export function countRepeatedCritiques(trace) {
  if (!Array.isArray(trace)) throw new TypeError('trace must be an array');
  const seen = new Map();
  let repeats = 0;
  for (const entry of trace) {
    if (!isPlainObject(entry) || entry.role !== 'critic') continue;
    const key = `${entry.verdict}|${entry.action}`;
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    if (count > 1) repeats += 1;
  }
  return repeats;
}

function budgetDefaults(config) {
  const maxSteps = Number.isInteger(config?.maxSteps) && config.maxSteps > 0 ? config.maxSteps : 12;
  const maxRevisions =
    Number.isInteger(config?.maxRevisions) && config.maxRevisions >= 0 ? config.maxRevisions : 2;
  return { maxSteps, maxRevisions };
}

function sectionText(config) {
  const { maxSteps, maxRevisions } = budgetDefaults(config);
  return [
    'Model-chain orchestration (BioChatter-style reflexion) is active for this turn.',
    'A primary model drafts, an independently prompted critic checks the draft, and a critic error may trigger one bounded rewrite or a forwarded correction.',
    `Budgets: maxSteps=${maxSteps}, maxRevisions=${maxRevisions}.`,
    'Critic verdicts are advisory; domain experts must validate every use case.',
  ].join(' ');
}

function createService(config = {}) {
  const sessions = new Map();
  const service = {
    validate: validateChain,
    compile: compileChain,
    run: runChain,
    countRepeatedCritiques,
    createSession(meta = {}) {
      const id = randomUUID();
      const session = { id, meta, createdAt: Date.now(), lastRun: null };
      sessions.set(id, session);
      return session;
    },
    getSession(id) {
      return sessions.get(id) ?? null;
    },
    recordRun(id, result) {
      const session = sessions.get(id);
      if (!session) throw new Error(`unknown session: ${id}`);
      session.lastRun = result;
      return session;
    },
  };
  return service;
}

function extractMessageText(message) {
  if (typeof message === 'string') return message;
  if (!isPlainObject(message)) return '';
  if (typeof message.text === 'string') return message.text;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter((block) => isPlainObject(block) && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function createInbox(onWake) {
  const nextTurn = [];
  const nextStep = [];
  const normalizeTarget = (target) =>
    target === 'next-step' || target === 'nextStep' ? 'nextStep' : 'nextTurn';
  const list = (target) => (normalizeTarget(target) === 'nextStep' ? nextStep : nextTurn);
  const removeFrom = (array, id) => {
    const at = array.findIndex((message) => message?.id === id);
    if (at < 0) return false;
    array.splice(at, 1);
    return true;
  };
  const inbox = {
    nextTurn,
    nextStep,
    clear() {
      nextTurn.length = 0;
      nextStep.length = 0;
    },
    append(target, message) {
      list(target).push(message);
    },
    prepend(target, message) {
      list(target).unshift(message);
    },
    replace(id, message) {
      for (const array of [nextStep, nextTurn]) {
        const at = array.findIndex((entry) => entry?.id === id);
        if (at >= 0) {
          array[at] = message;
          return true;
        }
      }
      return false;
    },
    remove(id) {
      return removeFrom(nextStep, id) || removeFrom(nextTurn, id);
    },
    splice(target, start, deleteCount, inserted = []) {
      return list(target).splice(start, deleteCount, ...inserted);
    },
    onWake,
  };
  return inbox;
}

function assistantMessage(text, modelOptions) {
  return {
    id: randomUUID(),
    role: 'assistant',
    content: [{ type: 'text', text }],
    source: {
      kind: 'model',
      provider: modelOptions.provider,
      model: modelOptions.model,
    },
  };
}

// Native sessions store the compact attempt stream next to the assistant
// message; the durable log refuses an answer event without one. The chain's
// final answer is one settled text block, so its stream is the settled text
// block followed by the terminal finish chunk.
function assistantStream(text, time = Date.now()) {
  return [
    { type: 'chunk', time, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
    { type: 'text-chunks', time0: time, index: 0, dt: [], texts: [text] },
    { type: 'chunk', time, chunk: { type: 'block-end', index: 0, block: { type: 'text', text } } },
    { type: 'chunk', time, chunk: { type: 'finish', reason: { kind: 'stop' } } },
  ];
}

function createAgentFactory(ctx, service, config) {
  const { maxSteps, maxRevisions } = budgetDefaults(config);

  async function requestModel(agentState, signal, { system, user, lifecycle }) {
    const { provider, model, maxTokens } = agentState.modelOptions;
    if (typeof provider !== 'string' || typeof model !== 'string') {
      throw new Error('biochatter-reflexion-chain: agent options must name both provider and model');
    }
    // The chain link is a real model request dispatched by this agent, so it
    // carries the driving session id like a native step request.
    const request = {
      provider,
      model,
      messages: [
        { role: 'system', content: [{ type: 'text', text: system }] },
        { role: 'user', content: [{ type: 'text', text: user }] },
      ],
      maxTokens: Number.isInteger(maxTokens) ? maxTokens : 1024,
      ...(typeof agentState.sessionId === 'string' && agentState.sessionId !== ''
        ? { sessionId: agentState.sessionId }
        : {}),
      signal,
    };
    signal?.throwIfAborted?.();
    // Open the native step bracket and log the resolved envelope before the
    // request leaves the agent; the pump closes the last bracket after the
    // turn's answer event, and on failure before turn/end.
    if (lifecycle) lifecycle.beginStep({ provider, model, maxTokens: request.maxTokens });
    let text = '';
    const stream = ctx.llm.stream(request);
    for await (const chunk of stream) {
      signal?.throwIfAborted?.();
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
      if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') {
        throw new Error(`model request failed: ${JSON.stringify(chunk.reason.failure ?? chunk.reason)}`);
      }
      if (chunk?.type === 'finish' && chunk.reason?.kind === 'aborted') {
        throw new Error('model request aborted');
      }
    }
    if (text.trim() === '') throw new Error('model returned empty text');
    return text;
  }

  async function runAgentTurn(agentState, prompt, signal, lifecycle) {
    const assembled = await ctx.systemPrompt.assemble({});
    const baseSystem = (assembled.sections ?? [])
      .map((section) => (typeof section.text === 'string' ? section.text : ''))
      .filter((text) => text.trim() !== '')
      .join('\n\n');
    const plan = compileChain(config.graph ?? DEFAULT_GRAPH(), { maxSteps, maxRevisions });
    const result = await runChain(plan, prompt, {
      async primary({ revision, draft, critique }) {
        signal?.throwIfAborted?.();
        if (revision === 0 || !draft) {
          const text = await requestModel(agentState, signal, {
            system: `${baseSystem}\n\n${PRIMARY_INSTRUCTION}`,
            user: prompt,
            lifecycle,
          });
          return { text };
        }
        const text = await requestModel(agentState, signal, {
          system: `${baseSystem}\n\n${PRIMARY_INSTRUCTION}\n\n${REWRITE_INSTRUCTION}`,
          user: [
            'Original draft:',
            draft.text,
            '',
            'Critic correction:',
            `ISSUE: ${critique?.issue ?? 'unsupported claim'}`,
            `VERDICT: ${critique?.verdict ?? 'error'}`,
            `ACTION: ${critique?.action ?? 'revise'}`,
            '',
            'User task:',
            prompt,
          ].join('\n'),
          lifecycle,
        });
        return { text };
      },
      async critic({ draft }) {
        signal?.throwIfAborted?.();
        const text = await requestModel(agentState, signal, {
          system: `${baseSystem}\n\n${CRITIC_INSTRUCTION}`,
          user: ['Draft to review:', draft.text, '', 'User task:', prompt].join('\n'),
          lifecycle,
        });
        return parseCritique(text);
      },
    });
    return result;
  }

  async function createAgent(ownerCtx, options) {
    if (!isPlainObject(options) || typeof options.sessionId !== 'string' || options.sessionId === '') {
      throw new TypeError('createAgent requires a sessionId');
    }
    const session = ctx.sessions.prepare(
      options.sessionId,
      options.meta === undefined ? {} : { meta: options.meta },
    );
    // Take durable write ownership before publication, exactly as the replaced
    // loop does: without the backend handle the live feed has nowhere to route
    // this agent's events and the finished turn cannot be replayed.
    const persistence = typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : undefined;
    let stored;
    if (persistence !== undefined) {
      if (typeof persistence.create !== 'function') {
        throw new Error(
          'biochatter-reflexion-chain requires a session persistence backend exposing create()',
        );
      }
      stored = await persistence.create(session.header, {
        inheritedEventCount: session.inheritedEventCount,
      });
    }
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
    const agentState = {
      modelOptions: { ...(options.agentOptions ?? {}) },
      selection: undefined,
      sessionId: session.id,
    };
    // Native request lifecycle for the model calls this agent makes: every
    // chain link is bracketed by a real step and preceded by a full header
    // snapshot, inside the turn bracket opened by pump(). Without this the
    // chain issues bare model calls that no session log can replay.
    const requestLifecycle = (turn) => {
      let step = 0;
      let open = false;
      let previous = null;
      const closeStep = () => {
        if (!open) return;
        session.append('step/end', { turn, step });
        open = false;
      };
      return {
        get steps() {
          return step;
        },
        beginStep(config) {
          // The previous link's step stays open until the next one starts so
          // that the answer event can be appended inside a legal step span.
          closeStep();
          step += 1;
          session.append('step/start', { turn, step });
          open = true;
          // Each chain link starts a new request series; reasons follow the
          // agent-loop vocabulary (initial | series | change).
          let reason = 'initial';
          if (previous !== null) {
            reason =
              previous.provider === config.provider && previous.model === config.model
                ? 'series'
                : 'change';
          }
          // The turn/step fields are additive attribution markers: the
          // header stays a native snapshot payload (header + reason) while a
          // durable-log reader can still tell which step it belongs to.
          session.append('request/header', {
            turn,
            step,
            header: { config },
            reason,
            ...(reason === 'series' ? { startsSeries: true } : {}),
          });
          previous = config;
          return step;
        },
        closeStep,
        finish(text, modelOptions) {
          if (typeof text === 'string' && text.trim() !== '') {
            // assistant/message is a surface event and, like the native loop,
            // must be appended inside the open turn/step it belongs to.
            session.append(
              'assistant/message',
              {
                turn,
                step,
                message: assistantMessage(text, modelOptions),
                stream: assistantStream(text),
              },
              { surfaceOp: 'append' },
            );
          }
          closeStep();
        },
      };
    };
    const isQuiet = () => !pumping && maintenanceDepth === 0 && !pendingWake;
    const settle = () => {
      if (!isQuiet()) return;
      while (idleWaiters.length > 0) idleWaiters.shift()();
    };
    const abortError = (cause) =>
      new Error(`agent "${options.sessionId}" cancelled: ${cause?.kind ?? 'unknown'}`);
    const inbox = createInbox(() => {
      pendingWake = true;
      schedule();
    });
    const cancel = (cause, cancelOptions = {}) => {
      abortCause =
        cause && typeof cause === 'object' && typeof cause.kind === 'string'
          ? cause
          : { kind: 'user' };
      if (!cancelOptions.keepInbox) inbox.clear();
      pendingWake = false;
      if (activeAbort) activeAbort.abort(abortError(cause));
      if (!pumping && maintenanceDepth === 0) {
        status = 'idle';
        settle();
      }
    };
    const agent = {
      id: options.sessionId,
      ctx,
      options: agentState.modelOptions,
      model: {
        current() {
          return agentState.selection;
        },
        select(selection) {
          agentState.selection = { ...selection };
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
        if (!isPlainObject(message) || typeof message.id !== 'string') {
          throw new TypeError('agent input must be an identified message');
        }
        inbox.append(target, message);
        if (wakeup) {
          pendingWake = true;
          schedule();
        }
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
        if (typeof task !== 'function') throw new TypeError('runMaintenance requires a task');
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
      let lifecycle = null;
      try {
        session.append('turn/start', { turn });
        lifecycle = requestLifecycle(turn);
        const queued = inbox.nextTurn.splice(0, inbox.nextTurn.length);
        if (queued.length > 0) {
          const result = await runAgentTurn(
            agentState,
            extractMessageText(queued[0]),
            controller.signal,
            lifecycle,
          );
          // The answer event belongs to the open step; finish() appends it and
          // closes the bracket before turn/end.
          lifecycle.finish(result.finalText, agentState.modelOptions);
        }
      } catch (error) {
        if (controller.signal.aborted) {
          reason = { kind: 'aborted', reason: abortCause };
        } else {
          reason = {
            kind: 'error',
            error: {
              message: error instanceof Error ? error.message : String(error),
              code: 'UNKNOWN',
            },
          };
        }
      } finally {
        try {
          // A failed link may leave its step open; the native log needs every
          // step/start closed before turn/end.
          lifecycle?.closeStep?.();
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
    }

    function schedule() {
      if (pumping || disposed || maintenanceDepth > 0 || !pendingWake) return;
      queueMicrotask(() => {
        void pump();
      });
    }

    async function dispose() {
      if (disposed) return;
      disposed = true;
      cancel({ kind: 'disposed' }, { keepInbox: true });
      await agent.whenIdle();
      const failures = [];
      try {
        detachAgent?.();
      } catch (error) {
        failures.push(error);
      }
      if (stored !== undefined) {
        // Flush the owned log before leaving the session store so a later
        // readSession() sees the whole turn.
        try {
          await stored.close();
        } catch (error) {
          failures.push(error);
        }
      }
      detachSession?.();
      if (failures.length > 0) {
        throw new AggregateError(failures, 'biochatter-reflexion-chain agent disposal failed');
      }
    }

    try {
      detachSession = ctx.sessions.enter(session);
      ctx.sessions.announce(session);
      detachAgent = ctx.agents.enter(agent);
      await ctx.agents.announce(agent, 'startup');
    } catch (error) {
      detachAgent?.();
      if (stored !== undefined) await stored.close().catch(() => {});
      detachSession?.();
      throw error;
    }
    if (typeof ownerCtx?.effect === 'function') {
      ownerCtx.effect(
        () => () => {
          void dispose();
        },
        `biochatter-reflexion-chain.lifecycle(${agent.id})`,
      );
    }
    return { agent, dispose };
  }

  return {
    async createAgent(ownerCtx, options) {
      return createAgent(ownerCtx, options);
    },
    async resume() {
      throw new Error('biochatter-reflexion-chain factory does not support resuming persisted sessions');
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const service = createService(config);
  ctx.provide(SERVICE_KEY, service);

  // Compatibility for callers that read the service as a direct context member.
  try {
    if (ctx[SERVICE_KEY] === undefined) ctx[SERVICE_KEY] = service;
  } catch {
    // A read-only context proxy still exposes the service through provide/reflect.
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 60,
      text: () => sectionText(config),
    });
  }

  if (
    ctx.agents &&
    typeof ctx.agents.setFactory === 'function' &&
    ctx.sessions &&
    typeof ctx.sessions.prepare === 'function' &&
    ctx.llm &&
    typeof ctx.llm.stream === 'function'
  ) {
    const factory = createAgentFactory(ctx, service, config);
    const register = () => ctx.agents.setFactory(factory);
    if (typeof ctx.effect === 'function') {
      ctx.effect(register, 'biochatter-reflexion-chain.setFactory()');
    } else {
      register();
    }
  }

  return service;
}
