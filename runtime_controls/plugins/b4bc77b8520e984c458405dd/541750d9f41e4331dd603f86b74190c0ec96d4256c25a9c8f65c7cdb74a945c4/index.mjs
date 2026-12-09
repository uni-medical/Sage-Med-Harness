// LOCKED: false
// LOCKED: false
// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'dsh-mcts-orchestrator';
// The factory is a real replacement for @deepseek-ai/dsh-agent-loop, so the
// plugin needs the host services an agent turn actually uses.
export const inject = ['agents', 'sessions', 'tools', 'llm'];

// ---------------------------------------------------------------------------
// Pure MCTS logic (deterministic, independently testable)
// ---------------------------------------------------------------------------

export const ACTIONS = ['retrieve', 'analyze_molecule', 'select_molecule', 'analyze_interaction', 'decide', 'end'];

export function uctScore(winValue, visits, parentVisits, c = 1.4142135623730951) {
  if (!Number.isFinite(winValue) || !Number.isFinite(visits) || !Number.isFinite(parentVisits)) {
    throw new TypeError('uctScore requires finite numbers');
  }
  if (visits < 0 || parentVisits < 0) throw new RangeError('visits must be non-negative');
  if (visits === 0) return Infinity;
  const exploit = winValue / visits;
  const explore = c * Math.sqrt(Math.log(Math.max(parentVisits, 1)) / visits);
  return exploit + explore;
}

export function selectBestChild(children, parentVisits, c = 1.4142135623730951) {
  if (!Array.isArray(children) || children.length === 0) return null;
  let best = null;
  let bestScore = -Infinity;
  for (const child of children) {
    const score = uctScore(child.value ?? 0, child.visits ?? 0, parentVisits, c);
    if (score > bestScore) {
      bestScore = score;
      best = child;
    }
  }
  return best;
}

export function createNode({ action, parent = null, payload = null }) {
  if (!ACTIONS.includes(action)) throw new RangeError(`unknown action: ${action}`);
  return { id: randomUUID(), action, parent, children: [], visits: 0, value: 0, payload };
}

export function backpropagate(node, reward) {
  if (!Number.isFinite(reward)) throw new TypeError('reward must be finite');
  let cur = node;
  while (cur) {
    cur.visits += 1;
    cur.value += reward;
    cur = cur.parent;
  }
}

export function majorityVote(candidates, topN) {
  if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
  if (!Number.isInteger(topN) || topN < 0) throw new RangeError('topN must be a non-negative integer');
  const counts = new Map();
  for (const c of candidates) {
    if (typeof c !== 'string') continue;
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, topN)
    .map(([protein, votes]) => ({ protein, votes }));
}

export function dedupTopK(listA, listB) {
  const seen = new Set();
  const out = [];
  for (const item of [...listA, ...listB]) {
    if (typeof item !== 'string' || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

// ---------------------------------------------------------------------------
// MCTS controller: drives rollouts over an injected action executor
// ---------------------------------------------------------------------------

export class MctsController {
  /**
   * @param {object} options
   * @param {(context: {action: string, parent: object|null, index: number}) => Promise<object>|object} options.executor
   * @param {(leaf: object, controller: MctsController) => Promise<number>|number} options.scorer
   * @param {number} [options.rollouts]
   * @param {number} [options.c]
   * @param {number} [options.branching]
   * @param {number} [options.topN]
   * @param {number} [options.maxExecutions] hard per-run cap on executor calls
   */
  constructor({ executor, rollouts = 12, c = 1.4142135623730951, branching = 4, topN = 3, scorer, maxExecutions = Number.POSITIVE_INFINITY }) {
    if (typeof executor !== 'function') throw new TypeError('executor must be a function');
    if (typeof scorer !== 'function') throw new TypeError('scorer must be a function');
    if (!Number.isInteger(rollouts) || rollouts < 0) throw new RangeError('rollouts must be a non-negative integer');
    if (!Number.isInteger(branching) || branching < 1) throw new RangeError('branching must be a positive integer');
    if (!Number.isInteger(topN) || topN < 0) throw new RangeError('topN must be a non-negative integer');
    if (maxExecutions !== Number.POSITIVE_INFINITY && (!Number.isInteger(maxExecutions) || maxExecutions < 0)) {
      throw new RangeError('maxExecutions must be a non-negative integer');
    }
    this.executor = executor;
    this.scorer = scorer;
    this.rollouts = rollouts;
    this.c = c;
    this.branching = branching;
    this.topN = topN;
    this.maxExecutions = maxExecutions;
    this.root = createNode({ action: 'retrieve' });
    this.executions = 0;
    this.truncated = false;
    this.completedRollouts = 0;
    this.terminalCandidates = [];
    // Every model-produced candidate is retained as evidence about what the
    // model actually said. It is deliberately *not* a voting pool: only the
    // answers of rollouts that reached an End node may be voted on, because a
    // mid-tree analysis answer is not a rollout result (paper §2.5, §3.2).
    this.allCandidates = [];
    this.lastRun = null;
  }

  canExecute() {
    return this.executions < this.maxExecutions;
  }

  /**
   * Run the configured rollouts. The return value stays the selected
   * {protein, votes} array; run diagnostics live on `lastRun`.
   *
   * Paper semantics (§2.3, §2.5, §3.2): a rollout is scored, back-propagated
   * and counted only when the walk actually reaches an End node, and the final
   * majority vote runs over those End answers alone. If the model-call budget
   * cuts a rollout short, the controller stops there, reports the truncation,
   * and never promotes a mid-tree observation into the vote; the observed
   * candidates stay on `allCandidates` as evidence only.
   */
  async run() {
    for (let i = 0; i < this.rollouts; i += 1) {
      if (this.truncated || !this.canExecute()) break;
      const leaf = await this.selectAndExpand(this.root);
      if (!leaf) break;
      if (leaf.action !== 'end') {
        // The walk stopped mid-expansion because the budget ran out: there is
        // no terminal answer to score and this rollout is not complete.
        this.truncated = true;
        break;
      }
      const reward = await this.scorer(leaf, this);
      backpropagate(leaf, reward);
      if (typeof leaf.payload?.protein === 'string') this.terminalCandidates.push(leaf.payload.protein);
      this.completedRollouts += 1;
      if (this.truncated) break;
    }
    const selected = majorityVote(this.terminalCandidates, this.topN);
    this.lastRun = {
      selected,
      executions: this.executions,
      truncated: this.truncated,
      completedRollouts: this.completedRollouts,
      requestedRollouts: this.rollouts,
      terminalCandidates: this.terminalCandidates.length,
      observedCandidates: this.allCandidates.length,
    };
    return selected;
  }

  async selectAndExpand(node) {
    let cur = node;
    while (cur.action !== 'end') {
      if (cur.children.length === 0) {
        await this.expand(cur);
      }
      const next = selectBestChild(cur.children, cur.visits, this.c);
      if (!next) break;
      cur = next;
    }
    return cur;
  }

  async expand(node) {
    const index = ACTIONS.indexOf(node.action);
    const nextAction = ACTIONS[Math.min(index + 1, ACTIONS.length - 1)];
    // End and the final decision are single children; analysis actions branch
    // into several distinct model answers as in the paper.
    const count = nextAction === 'end' || nextAction === 'decide' ? 1 : this.branching;
    for (let branch = 0; branch < count; branch += 1) {
      if (!this.canExecute()) {
        this.truncated = true;
        break;
      }
      const payload = await this.executor({ action: nextAction, parent: node, index: branch });
      this.executions += 1;
      node.children.push(createNode({ action: nextAction, parent: node, payload }));
      if (typeof payload?.protein === 'string') this.allCandidates.push(payload.protein);
    }
  }
}

// ---------------------------------------------------------------------------
// DSH AgentFactory implementation
// ---------------------------------------------------------------------------

// Paper §3.2 runs a fixed budget of 12 rollouts, and the controller must not
// truncate them. One rollout costs 14 model-decided actions for the first walk
// (four children for each of A2/A3/A4 plus the single A5 and A6 answers) and at
// most 10 for a later walk that descends through already-expanded analysis
// children, so a complete 12-rollout search needs at most
// 14 + 11*10 = 124 model calls. The model-call budget defaults to 192, which
// covers the full paper budget with headroom for a wider tree; any budget
// truncation is still reported and never voted on (see MctsController.run).
export const DEFAULT_ROLLOUTS = 12;
export const DEFAULT_MAX_MODEL_CALLS = 192;
const DEFAULT_MAX_TOKENS = 1024;

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n');
}

function assistantMessage(content, provider, model) {
  return {
    id: randomUUID(),
    role: 'assistant',
    content,
    source: { kind: 'model', provider, model },
  };
}

function toolResultMessage(callId, content, isError) {
  return {
    id: randomUUID(),
    role: 'tool',
    source: { kind: 'tool', callId },
    toolCallId: callId,
    content,
    isError,
  };
}

function systemMessage(text) {
  return {
    id: randomUUID(),
    role: 'system',
    content: [{ type: 'text', text }],
    source: { kind: 'system-prompt' },
  };
}

/** Assemble the raw adapter stream into durable content blocks. */
async function collectContent(stream, signal) {
  const partials = new Map();
  const order = [];
  let finish = null;
  const ensure = (index, blockType) => {
    let partial = partials.get(index);
    if (!partial) {
      partial = { blockType, text: '', toolCallId: '', toolCallName: '', toolCallArguments: '' };
      partials.set(index, partial);
      order.push(index);
    }
    return partial;
  };
  for await (const chunk of stream) {
    if (signal.aborted) throw signal.reason ?? new Error('agent turn aborted');
    switch (chunk.type) {
      case 'block-start':
        ensure(chunk.index, chunk.blockType);
        break;
      case 'text-delta': {
        const partial = ensure(chunk.index, 'text');
        if (!partial.block) partial.text += chunk.text;
        break;
      }
      case 'reasoning-delta': {
        const partial = ensure(chunk.index, 'reasoning');
        if (!partial.block) partial.text += chunk.text;
        break;
      }
      case 'tool-call-delta': {
        const partial = ensure(chunk.index, 'tool-call');
        if (!partial.block) {
          partial.toolCallId = chunk.id;
          if (chunk.name) partial.toolCallName = chunk.name;
          partial.toolCallArguments += chunk.argumentsDelta;
        }
        break;
      }
      case 'block-end': {
        const partial = ensure(chunk.index, chunk.block.type);
        if (!partial.block) partial.block = chunk.block;
        break;
      }
      case 'finish':
        finish = chunk.reason;
        break;
      default:
        break;
    }
  }
  if (finish?.kind === 'error') throw new Error(finish.failure?.message ?? 'model request failed');
  if (finish?.kind === 'aborted') throw new Error('model request aborted');
  const content = [];
  for (const index of order) {
    const partial = partials.get(index);
    if (partial.block) {
      content.push(partial.block);
    } else if (partial.blockType === 'text' || partial.blockType === 'reasoning') {
      if (partial.text.length > 0) content.push({ type: partial.blockType, text: partial.text });
    } else if (partial.blockType === 'tool-call') {
      content.push({
        type: 'tool-call',
        id: partial.toolCallId,
        name: partial.toolCallName,
        arguments: partial.toolCallArguments,
      });
    }
  }
  return content;
}

class MctsInbox {
  constructor() {
    this.nextTurn = [];
    this.nextStep = [];
  }

  clear() {
    this.nextStep.splice(0);
    this.nextTurn.splice(0);
  }

  append(target, message) {
    if (target === 'next-turn') this.nextTurn.push(message);
    else this.nextStep.push(message);
  }

  prepend(target, message) {
    if (target === 'next-turn') this.nextTurn.unshift(message);
    else this.nextStep.unshift(message);
  }

  replace(messageId, message) {
    for (const list of [this.nextTurn, this.nextStep]) {
      const index = list.findIndex(item => item.id === messageId);
      if (index >= 0) {
        list[index] = message;
        return true;
      }
    }
    return false;
  }

  remove(messageId) {
    for (const list of [this.nextTurn, this.nextStep]) {
      const index = list.findIndex(item => item.id === messageId);
      if (index >= 0) {
        list.splice(index, 1);
        return true;
      }
    }
    return false;
  }

  splice(target, start, deleteCount, inserted) {
    const list = target === 'next-turn' ? this.nextTurn : this.nextStep;
    return list.splice(start, deleteCount, ...inserted);
  }
}

/**
 * Build one Agent bound to a real session and registry entry.
 * `runtimeCtx` is the plugin context that actually injects sessions/tools/llm;
 * `ownerCtx` only owns lifecycle effects and deliberately does not inject them.
 */
async function makeAgent({ runtimeCtx, ownerCtx, options, config }) {
  const sessionId = options?.sessionId ?? randomUUID();
  const session = runtimeCtx.sessions.prepare(sessionId, { meta: options?.meta ?? {} });
  // Durability contract of the native loop: a factory-built session takes write
  // ownership of its stored log before it is published, so every appended event
  // is routed to the persistence backend and a disposed session stays replayable
  // through ctx.sessionQuery.
  const persistence = runtimeCtx.get('sessionPersistence');
  const stored = persistence === undefined
    ? undefined
    : {
      handle: await persistence.create(session.header, { inheritedEventCount: session.inheritedEventCount }),
    };
  let detachSession;
  try {
    detachSession = runtimeCtx.sessions.enter(session);
    runtimeCtx.sessions.announce(session);
  } catch (error) {
    await stored?.handle.close().catch(() => {});
    throw error;
  }

  let selection = options?.agentOptions?.provider && options.agentOptions?.model
    ? {
      provider: options.agentOptions.provider,
      model: options.agentOptions.model,
      ...options.agentOptions.reasoningEffort === undefined ? {} : { reasoningEffort: options.agentOptions.reasoningEffort },
    }
    : undefined;
  const inbox = new MctsInbox();
  const history = [];
  let lastTurn = 0;
  let step = 0;
  let activity = null;
  let maintenance = null;
  let abort = null;
  let disposed = false;
  let detachAgent = null;
  let unbindOwner = null;
  let requestHeaderLogged = false;

  // Native DSH loop contract: every model request series is announced by a
  // request/header event so the session log replays which config and tool
  // surface produced each answer. A replacement loop must keep that record.
  const recordRequestHeader = (request) => {
    const header = {
      config: {
        provider: request.provider,
        model: request.model,
        ...request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort },
        ...request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens },
      },
      ...request.tools.length === 0 ? {} : { tools: request.tools },
    };
    const baseline = session.requestHeader();
    if (!requestHeaderLogged) {
      session.append('request/header', { header, reason: baseline === undefined ? 'initial' : 'resume' });
      requestHeaderLogged = true;
      return;
    }
    const sameConfig = baseline?.config?.provider === header.config.provider
      && baseline?.config?.model === header.config.model
      && baseline?.config?.reasoningEffort === header.config.reasoningEffort
      && baseline?.config?.maxTokens === header.config.maxTokens;
    const sameTools = JSON.stringify(baseline?.tools ?? []) === JSON.stringify(header.tools ?? []);
    if (!sameConfig || !sameTools) session.append('request/header', { header, reason: 'change' });
  };

  const agent = {
    id: sessionId,
    session,
    ctx: runtimeCtx,
    options: options?.agentOptions ?? {},
    model: {
      current: () => selection === undefined ? undefined : { ...selection },
      select(next) {
        if (!next || typeof next.provider !== 'string' || typeof next.model !== 'string') {
          throw new TypeError('model.select requires provider and model');
        }
        selection = {
          provider: next.provider,
          model: next.model,
          ...next.reasoningEffort === undefined ? {} : { reasoningEffort: next.reasoningEffort },
        };
      },
    },
    inbox,
    get status() {
      return activity !== null || maintenance !== null ? 'running' : 'idle';
    },
    cancel(cause = { kind: 'user' }, cancelOptions = {}) {
      if (!cancelOptions.keepInbox) inbox.clear();
      abort?.abort(cause);
    },
    whenIdle() {
      if (activity !== null) return activity;
      if (maintenance !== null) return maintenance;
      return Promise.resolve();
    },
    async runMaintenance(task) {
      if (typeof task !== 'function') throw new TypeError('runMaintenance requires a task function');
      if (disposed) throw new Error(`agent "${sessionId}" is disposed`);
      if (activity !== null || maintenance !== null) throw new Error(`agent "${sessionId}" is not idle`);
      const controller = new AbortController();
      abort = controller;
      maintenance = (async () => {
        try {
          return await task(controller.signal);
        } finally {
          maintenance = null;
          abort = null;
          if (!disposed) wake();
        }
      })();
      return maintenance;
    },
    send(message, target = 'next-turn', wakeup = true) {
      inbox.append(target, message);
      if (wakeup) wake();
    },
    followup(message) {
      inbox.append('next-turn', message);
      wake();
    },
    steer(message) {
      inbox.append('next-step', message);
      wake();
    },
    inject(message) {
      inbox.append('next-step', message);
    },
  };

  const resolveSelection = () => {
    if (selection === undefined) {
      throw new Error(`agent "${sessionId}" has no model route; pass agentOptions.provider/model or call agent.model.select()`);
    }
    return selection;
  };

  const actionPrompt = (action, index, parent) => {
    const prior = typeof parent?.payload?.text === 'string' ? parent.payload.text.slice(0, 800) : '';
    const guidance = {
      analyze_molecule: 'Analyze the query molecule. Name candidate proteins exactly as protein-<id> and cite the binding evidence you used.',
      select_molecule: 'Select the most promising molecule/protein pair from the prior analysis. If a concrete tool action is needed, call the available tool.',
      analyze_interaction: 'Analyze the selected protein-ligand interaction and name the candidate protein exactly as protein-<id>.',
      decide: 'Decide whether the current candidate is supported by binding evidence. Answer with the protein-<id> candidate and a short rationale.',
      end: 'Return the final protein-<id> candidate selected by the interaction analysis.',
    }[action] ?? 'Continue the MCTS action sequence.';
    return {
      id: randomUUID(),
      role: 'user',
      content: [{
        type: 'text',
        text: `MCTS action: ${action} (branch ${index + 1}). ${guidance}${prior ? `\nPrior branch observation: ${prior}` : ''}`,
      }],
      source: { kind: 'user' },
    };
  };

  const performAction = async ({ action, parent, index, turn, signal }) => {
    step += 1;
    const currentStep = step;
    session.append('step/start', { turn, step: currentStep });
    let toolSet;
    try {
      const modelSelection = resolveSelection();
      toolSet = await runtimeCtx.tools.resolve({ agent, modelSelection, signal });
      const request = {
        provider: modelSelection.provider,
        model: modelSelection.model,
        messages: [
          systemMessage('You are an MCTS orchestration agent. Follow the fixed action sequence and report candidate proteins from the model evidence.'),
          ...history,
          actionPrompt(action, index, parent),
        ],
        tools: runtimeCtx.tools.schemas(agent, toolSet),
        maxTokens: config.maxTokens,
        signal,
        sessionId: session.id,
      };
      recordRequestHeader(request);
      const content = await collectContent(runtimeCtx.llm.stream(request), signal);
      const message = assistantMessage(content, request.provider, request.model);
      history.push(message);
      session.append('assistant/message', { turn, step: currentStep, message, stream: [] }, { surfaceOp: 'append' });

      const calls = content.filter(block => block.type === 'tool-call');
      if (calls.length > 0) {
        const batch = await runtimeCtx.tools.execute({
          calls,
          signal,
          agent,
          log: { turn, step: currentStep },
          maxParallelToolCalls: 1,
          toolSet,
        });
        for (const item of batch.results) {
          history.push(toolResultMessage(item.callId, item.result.content, item.result.isError));
        }
      }

      const text = contentText(content);
      const proteins = [...new Set(text.match(/protein-[A-Za-z0-9_-]+/gi) ?? [])];
      const absolute = /(binding evidence|plausible|supported|selected|yes)/i.test(text) ? 1 : 0;
      return {
        action,
        index,
        protein: proteins[0] ?? null,
        proteins,
        text,
        absolute,
      };
    } finally {
      toolSet?.dispose();
      session.append('step/end', { turn, step: currentStep });
    }
  };

  const scoreLeaf = (leaf, controller) => {
    const payload = leaf.payload ?? {};
    const protein = typeof payload.protein === 'string' ? payload.protein : null;
    const total = controller.allCandidates.length;
    const frequency = protein !== null && total > 0
      ? controller.allCandidates.filter(candidate => candidate === protein).length / total
      : 0;
    const absolute = Number(payload.absolute ?? 0);
    // The paper combines a relative vote-derived reward with an absolute
    // task-success reward. Both terms here come from the model's own output.
    return (frequency + absolute) / 2;
  };

  async function driveTurn() {
    const turn = ++lastTurn;
    const controller = new AbortController();
    abort = controller;
    const signal = controller.signal;
    session.append('turn/start', { turn });
    // Step numbers restart at 1 in every turn: the session log validator
    // requires step/start to open the next step of the current turn.
    step = 0;
    let ended = false;
    try {
      // Wake synchronously opens the turn, then yields once before claiming the
      // inbox. This preserves the native contract that a message removed before
      // its step is admitted still settles a real (empty) turn.
      await Promise.resolve();
      const claimed = [...inbox.nextTurn.splice(0), ...inbox.nextStep.splice(0)];
      if (claimed.length === 0) {
        session.append('turn/end', { turn, reason: { kind: 'completed' } });
        ended = true;
        return;
      }
      for (const message of claimed) {
        session.append('user/message', message, { surfaceOp: 'append' });
        history.push(message);
      }
      const mcts = new MctsController({
        rollouts: config.rollouts,
        branching: config.branching,
        topN: config.topN,
        c: config.c,
        maxExecutions: config.maxModelCalls,
        executor: ({ action, parent, index }) => performAction({ action, parent, index, turn, signal }),
        scorer: scoreLeaf,
      });
      const selected = await mcts.run();
      const summary = selected.length > 0
        ? selected.map(({ protein, votes }) => `${protein} (${votes} vote${votes === 1 ? '' : 's'})`).join(', ')
        : 'no candidate protein was produced by the model (no completed rollout reached an End answer)';
      const finalText = `MCTS completed ${mcts.completedRollouts}/${mcts.rollouts} rollout(s) over ${mcts.executions} model-decided action(s)${mcts.truncated ? ' (model-call budget reached)' : ''}. Selected candidate proteins by majority vote: ${summary}.`;
      const route = resolveSelection();
      const finalMessage = assistantMessage([{ type: 'text', text: finalText }], route.provider, route.model);
      history.push(finalMessage);
      // The summary is a model message too: the session log only admits an
      // assistant/message while its own turn and step are open.
      step += 1;
      session.append('step/start', { turn, step });
      try {
        session.append('assistant/message', { turn, step, message: finalMessage, stream: [] }, { surfaceOp: 'append' });
      } finally {
        session.append('step/end', { turn, step });
      }
      session.append('turn/end', { turn, reason: { kind: 'completed' } });
      ended = true;
    } catch (error) {
      if (!ended) {
        try {
          session.append('turn/end', {
            turn,
            reason: signal.aborted
              ? { kind: 'aborted', reason: { kind: 'user' } }
              : { kind: 'error', error: { message: String(error?.message ?? error), code: 'UNKNOWN' } },
          });
        } catch {
          // Session teardown may already have detached the log; the live turn
          // still settles for whenIdle/dispose.
        }
      }
    } finally {
      abort = null;
    }
  }

  function wake() {
    if (disposed || activity !== null || maintenance !== null) return;
    if (inbox.nextTurn.length === 0 && inbox.nextStep.length === 0) return;
    activity = driveTurn().finally(() => {
      activity = null;
      if (!disposed) wake();
    });
  }

  let teardownPromise = null;
  const teardown = () => (teardownPromise ??= (async () => {
    if (disposed) return;
    disposed = true;
    agent.cancel({ kind: 'disposed' }, { keepInbox: true });
    try {
      if (activity !== null) await activity;
    } catch {
      // driveTurn settles its own turn; teardown only needs quiescence.
    }
    if (runtimeCtx.sessions.get(sessionId) === session) {
      try {
        await runtimeCtx.sessions.flush(session);
      } catch (error) {
        runtimeCtx.logger?.warn(`mcts session "${sessionId}": final durability flush failed: ${String(error)}`);
      }
    }
    detachAgent?.();
    detachSession();
    await stored?.handle.close().catch(() => {});
    unbindOwner?.();
  })());

  detachAgent = runtimeCtx.agents.enter(agent);
  unbindOwner = ownerCtx.effect(() => () => teardown(), `mcts-agent(${sessionId}).ownerBinding`);

  return {
    agent,
    async announce(signal) {
      await runtimeCtx.agents.announce(agent, 'startup', signal);
    },
    async dispose() {
      await teardown();
      if (runtimeCtx.sessions.get(sessionId) === session) detachSession();
      if (runtimeCtx.agents.get(sessionId) === agent) detachAgent?.();
    },
  };
}

export function apply(ctx, config = {}) {
  const resolved = {
    rollouts: config.rollouts ?? DEFAULT_ROLLOUTS,
    branching: config.branching ?? 4,
    topN: config.topN ?? 3,
    c: config.c ?? 1.4142135623730951,
    maxModelCalls: config.maxModelCalls ?? DEFAULT_MAX_MODEL_CALLS,
    maxTokens: config.maxTokens ?? DEFAULT_MAX_TOKENS,
  };

  const factory = {
    async createAgent(ownerCtx, options) {
      const handle = await makeAgent({ runtimeCtx: ctx, ownerCtx, options, config: resolved });
      try {
        await handle.announce(options?.signal);
      } catch (error) {
        await handle.dispose();
        throw error;
      }
      return { agent: handle.agent, dispose: () => handle.dispose() };
    },
    async resume(ownerCtx, options) {
      // Resume is a real factory entry point too; without persistence this
      // creates a fresh session under the caller-supplied identity.
      return this.createAgent(ownerCtx, options);
    },
  };

  ctx.effect(() => ctx.agents.setFactory(factory));
}