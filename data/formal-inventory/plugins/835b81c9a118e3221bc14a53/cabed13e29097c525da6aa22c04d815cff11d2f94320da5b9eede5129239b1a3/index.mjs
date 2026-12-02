// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'emulatrx-graph-orchestrator';
export const inject = ['agents', 'sessions', 'llm'];

const PLUGIN_PREFIX = 'emulatrx-graph';

/* ------------------------------------------------------------------ *
 * 纯逻辑：图状态机引擎（可独立单元测试，不依赖 DSH）
 * ------------------------------------------------------------------ */

/**
 * 创建一个图定义。
 * nodes: [{ id, kind?: 'agent'|'supervisor'|'terminal', run?: async (state, ctx) => partialState }]
 * edges: [{ from, to, when?: (state) => boolean, label?: string }]
 */
export function createGraph({ nodes, edges, start, maxSteps = 32 }) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new TypeError('createGraph: nodes must be a non-empty array');
  }
  if (!Array.isArray(edges)) {
    throw new TypeError('createGraph: edges must be an array');
  }
  if (typeof start !== 'string') {
    throw new TypeError('createGraph: start must be a node id string');
  }
  if (!Number.isInteger(maxSteps) || maxSteps <= 0) {
    throw new TypeError('createGraph: maxSteps must be a positive integer');
  }
  const nodeMap = new Map();
  for (const node of nodes) {
    if (!node || typeof node.id !== 'string' || node.id.length === 0) {
      throw new TypeError('createGraph: every node needs a non-empty string id');
    }
    if (nodeMap.has(node.id)) {
      throw new TypeError(`createGraph: duplicate node id ${node.id}`);
    }
    nodeMap.set(node.id, node);
  }
  if (!nodeMap.has(start)) {
    throw new TypeError(`createGraph: start node ${start} not found`);
  }
  const adjacency = new Map();
  for (const id of nodeMap.keys()) adjacency.set(id, []);
  for (const edge of edges) {
    if (!edge || typeof edge.from !== 'string' || typeof edge.to !== 'string') {
      throw new TypeError('createGraph: every edge needs from/to strings');
    }
    if (!nodeMap.has(edge.from)) {
      throw new TypeError(`createGraph: edge from unknown node ${edge.from}`);
    }
    if (!nodeMap.has(edge.to)) {
      throw new TypeError(`createGraph: edge to unknown node ${edge.to}`);
    }
    if (edge.when !== undefined && typeof edge.when !== 'function') {
      throw new TypeError('createGraph: edge.when must be a function when provided');
    }
    adjacency.get(edge.from).push(edge);
  }
  return { nodes: nodeMap, adjacency, start, maxSteps };
}

/**
 * 从当前节点选出下一条边。返回 { edge } 或 { terminal: true } 或 { error }。
 * 守卫函数按声明顺序求值，第一条为真的边胜出。
 */
export function selectTransition(graph, currentNodeId, state) {
  if (!graph || !graph.adjacency) {
    throw new TypeError('selectTransition: invalid graph');
  }
  const outgoing = graph.adjacency.get(currentNodeId);
  if (!outgoing) {
    return { error: `unknown node ${currentNodeId}` };
  }
  if (outgoing.length === 0) {
    return { terminal: true };
  }
  for (const edge of outgoing) {
    let ok;
    try {
      ok = edge.when ? Boolean(edge.when(state)) : true;
    } catch (err) {
      return { error: `edge guard threw: ${err && err.message ? err.message : String(err)}` };
    }
    if (ok) return { edge };
  }
  return { terminal: true };
}

/**
 * 集中可序列化状态对象。所有对话历史与数据变换写入这里。
 */
export function createRunState({ runId, start, input } = {}) {
  return {
    runId: runId || randomUUID(),
    start: start || null,
    currentNode: start || null,
    step: 0,
    status: 'pending',
    input: input === undefined ? null : input,
    history: [],
    data: {},
    transitions: [],
    error: null,
  };
}

/**
 * 记录一次节点执行结果到状态（纯函数，返回新状态）。
 */
export function recordNodeResult(state, { nodeId, output, patch } = {}) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('recordNodeResult: state must be an object');
  }
  if (typeof nodeId !== 'string' || nodeId.length === 0) {
    throw new TypeError('recordNodeResult: nodeId must be a non-empty string');
  }
  const next = {
    ...state,
    step: state.step + 1,
    history: [...state.history, { nodeId, output: output === undefined ? null : output, at: state.step }],
    data: patch && typeof patch === 'object' ? { ...state.data, ...patch } : state.data,
  };
  return next;
}

/**
 * 记录一次转移（纯函数，返回新状态）。
 */
export function recordTransition(state, { from, to, label } = {}) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('recordTransition: state must be an object');
  }
  return {
    ...state,
    currentNode: to,
    transitions: [...state.transitions, { from, to, label: label || null, at: state.step }],
  };
}

/**
 * 终止判定：达到 maxSteps、无出边、或显式终止节点。
 */
export function shouldTerminate(graph, state) {
  if (!graph || !state) throw new TypeError('shouldTerminate: graph and state required');
  if (state.status === 'done' || state.status === 'failed') return true;
  if (state.step >= graph.maxSteps) return true;
  const node = graph.nodes.get(state.currentNode);
  if (node && node.kind === 'terminal') return true;
  const outgoing = graph.adjacency.get(state.currentNode);
  if (!outgoing || outgoing.length === 0) return true;
  return false;
}

/**
 * 序列化状态为可复现 JSON 字符串。
 */
export function serializeState(state) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('serializeState: state must be an object');
  }
  return JSON.stringify(state);
}

/**
 * 反序列化状态。
 */
export function deserializeState(json) {
  if (typeof json !== 'string') {
    throw new TypeError('deserializeState: json must be a string');
  }
  const parsed = JSON.parse(json);
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.history)) {
    throw new TypeError('deserializeState: invalid state shape');
  }
  return parsed;
}

/**
 * 构建 EmulatRx 风格的默认图：Supervisor → Trialist → Informatician → Clinician → Statistician → Supervisor，
 * 并带 Informatician→Clinician、Statistician→Clinician 动态反馈边。
 * 节点 run 函数由调用方注入（真实 agent 执行），此处只定义拓扑与守卫。
 */
export function buildEmulatRxGraph({ runners = {}, maxSteps = 32 } = {}) {
  const mk = (id, kind) => ({
    id,
    kind,
    run: runners[id] || (async () => ({})),
  });
  const nodes = [
    mk('supervisor', 'supervisor'),
    mk('trialist', 'agent'),
    mk('informatician', 'agent'),
    mk('clinician', 'agent'),
    mk('statistician', 'agent'),
    { id: 'done', kind: 'terminal' },
  ];
  const edges = [
    { from: 'supervisor', to: 'trialist', when: (s) => s.data.phase === 'start' || s.data.phase === undefined },
    { from: 'supervisor', to: 'done', when: (s) => s.data.phase === 'finish' },
    { from: 'trialist', to: 'informatician' },
    { from: 'informatician', to: 'clinician', when: (s) => s.data.needsClinicalReview === true, label: 'feedback' },
    { from: 'informatician', to: 'statistician', when: (s) => s.data.needsClinicalReview !== true },
    { from: 'clinician', to: 'informatician', when: (s) => s.data.returnTo === 'informatician', label: 'feedback' },
    { from: 'clinician', to: 'statistician', when: (s) => s.data.returnTo !== 'informatician' },
    { from: 'statistician', to: 'clinician', when: (s) => s.data.needsClinicalReview === true, label: 'feedback' },
    { from: 'statistician', to: 'supervisor', when: (s) => s.data.needsClinicalReview !== true },
    { from: 'clinician', to: 'supervisor', when: (s) => s.data.returnTo === 'supervisor' },
  ];
  return createGraph({ nodes, edges, start: 'supervisor', maxSteps });
}
/* ================================================================== *
 * DSH 集成层：真实 AgentFactory / Agent / Session 生命周期
 *
 * 机制语义保持不变：集中可序列化图状态 + 由模型输出驱动的守卫边。
 * 修复点：不再自造 inbox/model，也不再从 ownerCtx 取 service；而是
 * 在 apply() 捕获宿主注入的 ctx，用 ctx.agents.setFactory 注册工厂，
 * 用 ctx.sessions / ctx.llm / sessionPersistence 走真实 Agent 契约。
 * ================================================================== */

const NODE_ROLE_LABELS = Object.freeze({
  supervisor: 'Supervisor',
  trialist: 'Trialist',
  informatician: 'Informatician',
  clinician: 'Clinician',
  statistician: 'Statistician',
});

const NODE_ROLE_INSTRUCTIONS = Object.freeze({
  supervisor:
    'Integrate the intermediate results of the specialist nodes and decide whether the pipeline must start or finish. '
    + 'Answer with "DECISION: CONTINUE" to start the specialist pipeline, or "DECISION: FINISH" to terminate the graph; keep additional text short.',
  trialist:
    'Draft the target trial emulation protocol: eligibility criteria, treatment strategies, the outcome definition, and the analysis plan. '
    + 'Report it in at most six sentences.',
  informatician:
    'Map the trial protocol onto the available observational cohort data, name the missing-data problems, and end the answer with '
    + '"NEEDS_CLINICAL_REVIEW: true" when a clinician must review the mapping, otherwise "NEEDS_CLINICAL_REVIEW: false".',
  clinician:
    'Review the data mapping or the analysis result for clinical validity and safety, then end the answer with '
    + '"RETURN_TO: statistician" for the default path, or "RETURN_TO: informatician" when the mapping must be redone.',
  statistician:
    'Analyse the mapped cohort and report the effect estimate with its confidence interval, then end the answer with '
    + '"NEEDS_CLINICAL_REVIEW: true" when a clinician must review the result, otherwise "NEEDS_CLINICAL_REVIEW: false".',
});

const DEFAULT_MAX_TOKENS = 1024;

/**
 * 把某个节点模型的文本输出折叠成守卫所需的数据补丁。
 * 这是模型决策进入图控制流的唯一入口。
 */
export function derivePatch(nodeId, output) {
  const text = typeof output === 'string' ? output : '';
  const patch = {};
  const decision = /\bDECISION\s*:\s*(CONTINUE|FINISH)\b/i.exec(text);
  if (decision) {
    // supervisor 的守卫读 phase==='start'/'finish'，CONTINUE 映射到 start。
    const value = decision[1].toLowerCase();
    patch.phase = nodeId === 'supervisor' ? (value === 'finish' ? 'finish' : 'start') : value;
  }
  const review = /\bNEEDS_CLINICAL_REVIEW\s*:\s*(true|false)\b/i.exec(text);
  if (review) patch.needsClinicalReview = review[1].toLowerCase() === 'true';
  const returnTo = /\bRETURN_TO\s*:\s*(trialist|informatician|clinician|statistician|supervisor)\b/i.exec(text);
  if (returnTo) patch.returnTo = returnTo[1].toLowerCase();
  if (nodeId === 'supervisor' && patch.phase === undefined) {
    // 缺少显式决策时按“继续”解释，否则首轮就会跳过全部专家节点。
    patch.phase = 'start';
  }
  return patch;
}

/** 节点系统提示：恰好一个 "Node role: <Label>" 标记 + 该角色的语义。 */
export function buildNodeSystemPrompt(nodeId) {
  const label = NODE_ROLE_LABELS[nodeId];
  const instructions = NODE_ROLE_INSTRUCTIONS[nodeId];
  if (label === undefined || instructions === undefined) {
    throw new TypeError(`${PLUGIN_PREFIX}: unknown graph node "${nodeId}"`);
  }
  return [
    'You are one reasoning node of an EmulatRx-style target trial emulation graph.',
    `Node role: ${label}`,
    'A deterministic orchestrator owns the control flow: it executes one node at a time, feeds you the centralized state, and follows the graph edge selected from your answer.',
    instructions,
    'Never invent patient data, cohort sizes, or effect estimates that the state does not contain.',
  ].join('\n');
}

/** 节点用户提示：原始任务 + 集中状态（JSON）+ 本节点执行指令。 */
export function buildNodeUserPrompt(state, nodeId, guidance = '') {
  if (!state || typeof state !== 'object') {
    throw new TypeError(`${PLUGIN_PREFIX}: buildNodeUserPrompt needs the centralized graph state`);
  }
  const sections = [`Original task:\n${inputText(state.input)}`];
  if (typeof guidance === 'string' && guidance.length > 0) {
    sections.push(`Additional guidance:\n${guidance}`);
  }
  sections.push(`Shared graph state (JSON):\n${JSON.stringify({
    runId: state.runId,
    currentNode: state.currentNode,
    step: state.step,
    status: state.status,
    data: state.data,
    history: state.history,
  })}`);
  sections.push(`Execute node "${nodeId}" now and answer inside that role only.`);
  return sections.join('\n\n');
}

/* ------------------------------------------------------------------ *
 * 宿主原生请求信封：request/header 与 request/context
 * ------------------------------------------------------------------ */

// 与 @deepseek-ai/dsh-llm 的 LlmCallConfig 字段一一对应。
const CALL_CONFIG_FIELDS = ['provider', 'model', 'reasoningEffort', 'temperature', 'maxTokens', 'stop'];

/**
 * 构造与宿主 @deepseek-ai/dsh-session `canonicalHeader` 同形的请求头快照。
 * 本插件运行在独立 probe profile 中，无法 import 宿主的 @deepseek-ai/* 包，
 * 因此按同一规则重建：config 只保留真实存在的调用配置字段，adapterDefaults
 * 只在宿主标记了真实默认值时出现（值为 true，且对应字段确实在 config 中）。
 */
export function buildRequestHeader(config, adapterDefaults) {
  if (!config || typeof config !== 'object') {
    throw new TypeError(`${PLUGIN_PREFIX}: buildRequestHeader needs a resolved call config`);
  }
  if (typeof config.provider !== 'string' || config.provider.length === 0) {
    throw new TypeError(`${PLUGIN_PREFIX}: request config needs a nonempty provider`);
  }
  if (typeof config.model !== 'string' || config.model.length === 0) {
    throw new TypeError(`${PLUGIN_PREFIX}: request config needs a nonempty model`);
  }
  const resolved = {};
  for (const field of CALL_CONFIG_FIELDS) {
    if (config[field] !== undefined) resolved[field] = config[field];
  }
  const defaults = {};
  if (adapterDefaults !== undefined && adapterDefaults !== null && typeof adapterDefaults === 'object') {
    for (const field of ['reasoningEffort', 'maxTokens']) {
      if (adapterDefaults[field] === true && resolved[field] !== undefined) defaults[field] = true;
    }
  }
  return {
    config: resolved,
    ...(Object.keys(defaults).length === 0 ? {} : { adapterDefaults: defaults }),
  };
}

/** 与宿主 `callConfigEquals` 相同的逐字段调用配置比较（含 stop 的元素级比较）。 */
export function sameCallConfig(a, b) {
  if (!a || !b) return a === b;
  if (a.provider !== b.provider
    || a.model !== b.model
    || a.reasoningEffort !== b.reasoningEffort
    || a.temperature !== b.temperature
    || a.maxTokens !== b.maxTokens) return false;
  if (a.stop === undefined || b.stop === undefined) return a.stop === b.stop;
  return a.stop.length === b.stop.length && a.stop.every((value, index) => value === b.stop[index]);
}

/** 与宿主 `headerEquals` 相同的请求头比较；插件不声明 tools，故两侧均为空。 */
export function requestHeaderEquals(a, b) {
  if (!a || !b) return a === b;
  if (!sameCallConfig(a.config, b.config)) return false;
  if (a.adapterDefaults?.reasoningEffort !== b.adapterDefaults?.reasoningEffort) return false;
  if (a.adapterDefaults?.maxTokens !== b.adapterDefaults?.maxTokens) return false;
  const left = a.tools ?? [];
  const right = b.tools ?? [];
  return left.length === right.length && JSON.stringify(left) === JSON.stringify(right);
}

/** 由已解析的调用配置与 prepared call 组装原生 request/context 快照。 */
export function buildRequestContext(config, prepared) {
  const contextWindow = prepared?.context?.contextWindow;
  const systemPromptUpdate = prepared?.systemPromptUpdate;
  return {
    provider: config.provider,
    model: config.model,
    ...(typeof contextWindow === 'number' ? { contextWindow } : {}),
    ...(systemPromptUpdate === undefined ? {} : { systemPromptUpdate }),
  };
}

/** 与宿主 buildRequest 相同的 request/context 变化判定。 */
export function requestContextEquals(a, b) {
  if (!a || !b) return a === b;
  return a.provider === b.provider
    && a.model === b.model
    && a.contextWindow === b.contextWindow
    && a.systemPromptUpdate === b.systemPromptUpdate;
}

/**
 * 每个图节点是一次独立的模型请求序列，因此除日志中的首个头之外，
 * 后续请求以 reason='series' + startsSeries 标记新序列；配置变化则记 'change'。
 */
export function requestHeaderReason(baseline, header) {
  if (baseline === undefined) return 'initial';
  if (requestHeaderEquals(baseline, header)) return 'series';
  return 'change';
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

function inputText(input) {
  const text = contentText(input && input.content);
  return text.length > 0 ? text : '(no user input recorded)';
}

function messageText(message) {
  return contentText(message && message.content);
}

function guidanceFromMessages(messages) {
  return messages.map(messageText).filter((text) => text.length > 0).join('\n\n');
}

function describeError(error) {
  if (error instanceof Error) return error.message || error.name || 'Error';
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function abortCause(signal) {
  if (!signal || !signal.aborted) return undefined;
  return signal.reason === undefined ? { kind: 'user' } : signal.reason;
}

function toError(reason, fallback) {
  if (reason instanceof Error) return reason;
  return new Error(fallback, reason === undefined ? undefined : { cause: reason });
}

/** 把不可取消的 Promise 绑到 signal 上：abort 立即 reject，后台仍会收尾。 */
function abortable(work, signal, label) {
  const promise = Promise.resolve(work);
  if (signal === undefined) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(toError(signal.reason, `${label} aborted`));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => { reject(toError(signal.reason, `${label} aborted`)); };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function lastUserInput(events) {
  let input = null;
  for (const event of events) {
    if (event && event.type === 'user/message' && event.data && typeof event.data === 'object') {
      input = {
        id: event.data.id,
        role: event.data.role === undefined ? 'user' : event.data.role,
        content: event.data.content,
        ...(event.data.source === undefined ? {} : { source: event.data.source }),
      };
    }
  }
  return input;
}

function highestTurn(events) {
  let highest = 0;
  for (const event of events) {
    if (!event || (event.type !== 'turn/start' && event.type !== 'turn/end')) continue;
    const turn = event.data && event.data.turn;
    if (Number.isInteger(turn) && turn > highest) highest = turn;
  }
  return highest;
}

function foldSelection(events) {
  let selection;
  for (const event of events) {
    if (!event || event.type !== 'model/selection') continue;
    const data = event.data;
    if (!data || typeof data.provider !== 'string' || typeof data.model !== 'string') continue;
    selection = {
      provider: data.provider,
      model: data.model,
      ...(data.reasoningEffort === undefined ? {} : { reasoningEffort: data.reasoningEffort }),
    };
  }
  return selection;
}

/** 崩溃恢复语义：为未闭合的最后一个回合补上合法收尾事件（seq 连续）。 */
function buildInterruptedClosers(events, startSeq) {
  const openTurns = new Set();
  let openStep;
  for (const event of events) {
    if (!event) continue;
    if (event.type === 'turn/start') {
      if (event.data && Number.isInteger(event.data.turn)) openTurns.add(event.data.turn);
    } else if (event.type === 'turn/end') {
      if (event.data && Number.isInteger(event.data.turn)) openTurns.delete(event.data.turn);
    } else if (event.type === 'step/start') {
      openStep = { turn: event.data && event.data.turn, step: event.data && event.data.step };
    } else if (event.type === 'step/end') {
      openStep = undefined;
    }
  }
  const closers = [];
  if (openTurns.size === 0) return closers;
  const turn = Math.max(...openTurns);
  const time = Date.now();
  let seq = startSeq;
  if (openStep !== undefined && openStep.turn === turn && Number.isInteger(openStep.step)) {
    closers.push({ type: 'step/end', seq: seq++, time, data: { turn, step: openStep.step } });
  }
  closers.push({ type: 'turn/end', seq: seq++, time, data: { turn, reason: { kind: 'interrupted' } } });
  return closers;
}

function userMessageData(message) {
  const role = message && typeof message.role === 'string' ? message.role : 'user';
  const content = Array.isArray(message && message.content)
    ? message.content
    : [{ type: 'text', text: String(message && message.content !== undefined ? message.content : '') }];
  return {
    id: typeof (message && message.id) === 'string' && message.id.length > 0 ? message.id : randomUUID(),
    role,
    content,
    source: message && message.source && typeof message.source === 'object' ? message.source : { kind: 'user' },
  };
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function cloneSelection(selection) {
  return selection === undefined ? undefined : { ...selection };
}

/* ------------------------------------------------------------------ *
 * 真实 Inbox：与原生 ReactLoopInbox 的可观察契约一致
 * ------------------------------------------------------------------ */

function createInbox({ session, agentId, isDetached, events }) {
  const queues = { 'next-turn': [], 'next-step': [] };

  function emitSplice(data) {
    if (isDetached()) return;
    session.append('agent/inbox/spliced', data);
  }

  function assertUnique(inserted) {
    const seen = new Set([...queues['next-step'], ...queues['next-turn']].map((message) => message && message.id));
    for (const message of inserted) {
      if (!message || typeof message !== 'object' || typeof message.id !== 'string' || message.id.length === 0) {
        throw new TypeError(`${PLUGIN_PREFIX}: every inbox message needs a non-empty string id`);
      }
      if (seen.has(message.id)) {
        throw new Error(`${PLUGIN_PREFIX}: agent "${agentId}" inbox already contains a message with id "${message.id}"`);
      }
      seen.add(message.id);
    }
  }

  function mutate(target, start, deleteCount, inserted, outcome) {
    const list = queues[target];
    assertUnique(inserted);
    const actualStart = start === Infinity
      ? list.length
      : (start < 0 ? Math.max(list.length + start, 0) : Math.min(start, list.length));
    const actualDeleteCount = Math.max(0, Math.min(deleteCount, list.length - actualStart));
    const removed = list.splice(actualStart, actualDeleteCount, ...inserted);
    if (actualDeleteCount > 0 || inserted.length > 0) {
      const data = { target, start: actualStart };
      if (actualDeleteCount > 0) data.removedCount = actualDeleteCount;
      data.inserted = inserted.map((message) => message);
      if (outcome !== undefined) data.outcome = outcome;
      emitSplice(data);
    }
    return removed;
  }

  const inbox = {
    get nextTurn() { return queues['next-turn']; },
    get nextStep() { return queues['next-step']; },
    get hasPending() { return queues['next-turn'].length + queues['next-step'].length > 0; },
    append(target, message) { return mutate(target, queues[target].length, 0, [message]); },
    prepend(target, message) { return mutate(target, 0, 0, [message]); },
    remove(id) {
      for (const target of ['next-step', 'next-turn']) {
        const index = queues[target].findIndex((message) => message && message.id === id);
        if (index >= 0) {
          mutate(target, index, 1, []);
          return true;
        }
      }
      return false;
    },
    clear() {
      mutate('next-step', 0, queues['next-step'].length, [], 'canceled');
      mutate('next-turn', 0, queues['next-turn'].length, [], 'canceled');
    },
    claim(target, _turn) {
      if (target !== 'next-turn' && target !== 'next-step') {
        throw new TypeError(`${PLUGIN_PREFIX}: unknown inbox target "${target}"`);
      }
      const claimed = [];
      claimed.push(...mutate('next-step', 0, queues['next-step'].length, []));
      if (target === 'next-turn') claimed.push(...mutate('next-turn', 0, 1, []));
      return claimed;
    },
  };

  // 从持久化的 agent/inbox/spliced 事件重建队列（resume 路径）。
  for (const event of events) {
    if (!event || event.type !== 'agent/inbox/spliced') continue;
    const data = event.data;
    if (!data || (data.target !== 'next-turn' && data.target !== 'next-step')) continue;
    const list = queues[data.target];
    const start = Number.isInteger(data.start) ? Math.max(0, Math.min(data.start, list.length)) : list.length;
    const removedCount = Number.isInteger(data.removedCount) && data.removedCount > 0 ? data.removedCount : 0;
    const inserted = Array.isArray(data.inserted) ? data.inserted : [];
    list.splice(start, Math.min(removedCount, list.length - start), ...inserted);
  }

  return inbox;
}

/* ------------------------------------------------------------------ *
 * Agent 运行时：phase / activity / turn / maintenance / dispose
 * ------------------------------------------------------------------ */

function createAgentRuntime({ hostCtx, graph, session, stored, agentOptions, seedEvents }) {
  const sessionId = session.id;
  const agentId = sessionId;
  const optionsSnapshot = Object.freeze({ ...agentOptions });
  const lifecycle = { ready: false, detached: false };
  const lifetime = new AbortController();
  const inbox = createInbox({ session, agentId, isDetached: () => lifecycle.detached, events: seedEvents });

  let selection = (typeof optionsSnapshot.provider === 'string' && optionsSnapshot.provider.length > 0
    && typeof optionsSnapshot.model === 'string' && optionsSnapshot.model.length > 0)
    ? {
      provider: optionsSnapshot.provider,
      model: optionsSnapshot.model,
      ...(optionsSnapshot.reasoningEffort === undefined ? {} : { reasoningEffort: optionsSnapshot.reasoningEffort }),
    }
    : foldSelection(seedEvents);

  let lastTurn = highestTurn(seedEvents);
  let runState = createRunState({ start: graph.start, input: lastUserInput(seedEvents) });
  let guidance = '';
  let phase = createIdlePhase();
  let activityDone = deferred();
  let disposing;

  const detachers = { agent: undefined, session: undefined };
  const hooks = { onDisposed: () => {} };

  function createIdlePhase() {
    return { kind: 'idle', abort: new AbortController(), turn: lastTurn, step: 0, wakeRequested: false };
  }

  function setPhase(next) {
    phase = next;
  }

  function appendEvent(type, data) {
    if (lifecycle.detached) return undefined;
    if (type === 'user/message') return session.append(type, data, { surfaceOp: 'append' });
    return session.append(type, data);
  }

  function assertLive() {
    if (lifetime.signal.aborted) throw toError(lifetime.signal.reason, `agent "${agentId}" lifecycle aborted`);
  }

  function endActivity(activity) {
    activity.resolve();
  }

  async function appendUnstoredSuffix() {
    if (stored === undefined) return;
    // oxlint-disable-next-line typescript/no-deprecated -- 与原生 appendUnstoredSuffix 一致
    const suffix = session.snapshotEvents(stored.storedCount);
    if (suffix.length === 0) return;
    await stored.handle.append(suffix);
    stored.storedCount += suffix.length;
  }

  function maintenance(job) {
    if (phase.kind !== 'idle') {
      throw new Error(`${PLUGIN_PREFIX}: agent "${agentId}" already has active work`);
    }
    const activity = deferred();
    activityDone = activity;
    const controller = new AbortController();
    const onLifetimeAbort = () => controller.abort(lifetime.signal.reason);
    if (lifetime.signal.aborted) controller.abort(lifetime.signal.reason);
    else lifetime.signal.addEventListener('abort', onLifetimeAbort, { once: true });
    const maintenancePhase = { kind: 'maintenance', abort: controller, turn: lastTurn, step: 0, wakeRequested: false };
    setPhase(maintenancePhase);
    return (async () => {
      try {
        return await job(controller.signal);
      } finally {
        lifetime.signal.removeEventListener('abort', onLifetimeAbort);
        const wakeAfter = maintenancePhase.wakeRequested;
        if (phase === maintenancePhase) setPhase(createIdlePhase());
        endActivity(activity);
        if (wakeAfter && inbox.hasPending) wakeDriver(false);
      }
    })();
  }

  function runMaintenance(job) {
    if (typeof job !== 'function') return Promise.reject(new TypeError(`${PLUGIN_PREFIX}: runMaintenance needs a job function`));
    return maintenance((signal) => job(signal));
  }

  function cancel(cause, options = {}) {
    if (!options.keepInbox) inbox.clear();
    if (phase.kind === 'idle') return;
    if (!options.keepInbox) phase.wakeRequested = false;
    phase.abort.abort(cause === undefined ? { kind: 'user' } : cause);
  }

  function wakeDriver(wakeAfterAbort) {
    if (lifetime.signal.aborted) return;
    if (phase.kind !== 'idle') {
      // 只有“当前活动不会自己再观察输入”时才需要锁存唤醒。
      if (phase.kind === 'maintenance' || phase.abort.signal.aborted) phase.wakeRequested = true;
      return;
    }
    const activity = deferred();
    activityDone = activity;
    setPhase({ kind: 'running', abort: new AbortController(), turn: lastTurn, step: 0, wakeRequested: false });
    const started = Promise.resolve().then(() => kick());
    void started.catch(() => {});
  }

  function kick() {
    const activity = activityDone;
    const running = (async () => {
      try {
        while (await turn()) { /* 还有待处理输入：连续开新回合 */ }
      } catch {
        // 回合原因已写入 turn/end；驱动器继续收敛到 idle。
      } finally {
        const wakeAfter = phase.kind === 'running' ? phase.wakeRequested : false;
        if (phase.kind === 'running') setPhase(createIdlePhase());
        endActivity(activity);
        if (wakeAfter && inbox.hasPending) wakeDriver(false);
      }
    })();
    void running.catch(() => {});
  }

  async function whenIdle() {
    let activity;
    do {
      activity = activityDone;
      await activity.promise;
    } while (activity !== activityDone);
  }

  function send(message, target, wakeup) {
    if (target !== 'next-turn' && target !== 'next-step') {
      throw new TypeError(`${PLUGIN_PREFIX}: unknown inbox target "${String(target)}"`);
    }
    const wakingAfterAbort = wakeup === true && phase.kind !== 'idle' && phase.abort.signal.aborted;
    const resolvedTarget = wakingAfterAbort ? 'next-turn' : target;
    inbox.append(resolvedTarget, message);
    if (wakeup === true) wakeDriver(wakingAfterAbort);
  }

  async function executeNode(nodeId, signal, turn) {
    if (selection === undefined) {
      throw new Error(`${PLUGIN_PREFIX}: agent "${agentId}" has no provider/model; set AgentOptions.provider and AgentOptions.model`);
    }
    const maxTokens = typeof optionsSnapshot.maxTokens === 'number' && optionsSnapshot.maxTokens > 0
      ? optionsSnapshot.maxTokens
      : DEFAULT_MAX_TOKENS;
    // 宿主原生请求构造：由 llm 服务解析 exact-model 配置与 adapter defaults，
    // 之后所有请求字段都从解析结果派生，保证日志里的 header 与实际分派一致。
    const prepared = await hostCtx.llm.prepareCall({
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      maxTokens,
    }, signal);
    signal.throwIfAborted();
    const config = prepared.config;
    const header = buildRequestHeader(config, prepared.adapterDefaults);
    const baseline = session.requestHeader();
    const reason = requestHeaderReason(baseline, header);
    appendEvent('request/header', {
      header,
      reason,
      ...(reason === 'initial' ? {} : { startsSeries: true }),
    });
    const context = buildRequestContext(config, prepared);
    if (!requestContextEquals(session.requestContext(), context)) {
      appendEvent('request/context', context);
    }
    const request = Object.freeze({
      ...config,
      messages: [
        { role: 'system', content: [{ type: 'text', text: buildNodeSystemPrompt(nodeId) }] },
        { role: 'user', content: [{ type: 'text', text: buildNodeUserPrompt(runState, nodeId, guidance) }] },
      ],
      sessionId,
      purpose: `emulatrx:${nodeId}:${turn}`,
      signal,
    });
    let output = '';
    for await (const chunk of prepared.stream(request)) {
      if (signal.aborted) throw toError(signal.reason, `${PLUGIN_PREFIX}: node "${nodeId}" aborted`);
      if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') output += chunk.text;
    }
    return output;
  }

  async function turn() {
    const signal = phase.abort.signal;
    signal.throwIfAborted();
    const turn = (Number.isInteger(phase.turn) ? phase.turn : lastTurn) + 1;
    lastTurn = turn;
    phase.turn = turn;
    phase.step = 0;
    let ends;
    appendEvent('turn/start', { turn });
    try {
      const claimed = inbox.claim('next-turn', turn);
      if (claimed.length === 0) {
        // 原生协议：被唤醒但输入已被移除时，仍须开合并结束一个真实回合。
        ends = { kind: 'completed' };
        return false;
      }
      const taskMessage = claimed[claimed.length - 1];
      guidance = guidanceFromMessages(claimed.slice(0, -1));
      runState = createRunState({ start: graph.start, input: cloneJson(userMessageData(taskMessage)) });
      for (const message of claimed) appendEvent('user/message', userMessageData(message));

      for (;;) {
        signal.throwIfAborted();
        const node = graph.nodes.get(runState.currentNode);
        if (node === undefined) throw new Error(`${PLUGIN_PREFIX}: graph node "${String(runState.currentNode)}" is not defined`);
        if (node.kind === 'terminal' || shouldTerminate(graph, runState)) {
          runState = { ...runState, status: 'done' };
          ends = { kind: 'completed' };
          break;
        }
        const step = phase.step + 1;
        phase.step = step;
        appendEvent('step/start', { turn, step });
        let output;
        try {
          output = await executeNode(node.id, signal, turn);
        } finally {
          appendEvent('step/end', { turn, step });
        }
        signal.throwIfAborted();
        const patch = derivePatch(node.id, output);
        runState = recordNodeResult(runState, { nodeId: node.id, output, patch });
        const selected = selectTransition(graph, runState.currentNode, runState);
        if (selected.error !== undefined) {
          throw new Error(`${PLUGIN_PREFIX}: ${selected.error}`);
        }
        if (selected.terminal === true) {
          runState = { ...runState, status: 'done' };
          ends = { kind: 'completed' };
          break;
        }
        runState = recordTransition(runState, { from: node.id, to: selected.edge.to, label: selected.edge.label });
      }
    } catch (error) {
      const cause = abortCause(signal);
      if (cause !== undefined) {
        ends = { kind: 'aborted', reason: cause };
        throw toError(cause, `${PLUGIN_PREFIX}: turn ${turn} aborted`);
      }
      const failure = { message: describeError(error), code: 'UNKNOWN' };
      runState = { ...runState, status: 'failed', error: failure };
      ends = { kind: 'error', error: failure };
      throw error;
    } finally {
      appendEvent('turn/end', { turn, reason: ends === undefined ? { kind: 'completed' } : ends });
    }
    if (!inbox.hasPending) return false;
    phase.abort = new AbortController();
    phase.wakeRequested = false;
    phase.step = 0;
    return true;
  }

  function modelSelect(next) {
    if (!next || typeof next !== 'object' || typeof next.provider !== 'string' || next.provider.length === 0
      || typeof next.model !== 'string' || next.model.length === 0) {
      throw new TypeError(`${PLUGIN_PREFIX}: model selection needs a non-empty provider and model`);
    }
    selection = {
      provider: next.provider,
      model: next.model,
      ...(next.reasoningEffort === undefined ? {} : { reasoningEffort: next.reasoningEffort }),
    };
    appendEvent('model/selection', { ...selection });
  }

  const agent = {
    id: agentId,
    session,
    ctx: hostCtx,
    options: optionsSnapshot,
    model: Object.freeze({ current: () => cloneSelection(selection), select: modelSelect }),
    inbox,
    get status() { return phase.kind === 'idle' ? 'idle' : 'running'; },
    get state() { return cloneJson(runState); },
    cancel,
    whenIdle,
    runMaintenance,
    send,
    followup(message) { send(message, 'next-turn', true); },
    steer(message) { send(message, 'next-step', true); },
    inject(message) { send(message, 'next-step', false); },
    dispose,
  };

  async function startup(source, callerSignal, setup) {
    const onCallerAbort = () => lifetime.abort(toError(callerSignal.reason, `agent "${agentId}" creation aborted`));
    if (callerSignal !== undefined) {
      if (callerSignal.aborted) onCallerAbort();
      else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    try {
      return await maintenance(async (signal) => {
        assertLive();
        await abortable(appendUnstoredSuffix(), signal, `${PLUGIN_PREFIX}: persist seed`);
        assertLive();
        detachers.session = hostCtx.sessions.enter(session);
        hostCtx.sessions.announce(session);
        assertLive();
        if (typeof setup === 'function') {
          const commit = await abortable(Promise.resolve().then(() => setup(hostCtx, agent)), signal, `${PLUGIN_PREFIX}: setup`);
          assertLive();
          if (commit && typeof commit.commit === 'function') commit.commit();
          assertLive();
        }
        detachers.agent = hostCtx.agents.enter(agent);
        await abortable(hostCtx.agents.announce(agent, source, signal), signal, `${PLUGIN_PREFIX}: announce`);
        assertLive();
        lifecycle.ready = true;
        return { agent, dispose };
      });
    } catch (error) {
      cancel({ kind: 'disposed' }, { keepInbox: true });
      await dispose().catch(() => {});
      throw error;
    } finally {
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }

  function dispose() {
    if (disposing !== undefined) return disposing;
    disposing = (async () => {
      const failures = [];
      lifetime.abort({ kind: 'disposed' });
      try {
        cancel({ kind: 'disposed' }, { keepInbox: !lifecycle.ready });
      } catch (error) {
        failures.push(error);
      }
      try {
        await whenIdle();
      } catch (error) {
        failures.push(error);
      }
      try {
        await stored?.handle.close();
      } catch (error) {
        failures.push(error);
      }
      lifecycle.detached = true;
      try {
        detachers.agent?.();
        detachers.session?.();
      } catch (error) {
        failures.push(error);
      }
      try {
        hooks.onDisposed();
      } catch (error) {
        failures.push(error);
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, `${PLUGIN_PREFIX}: agent "${agentId}" disposal failed`);
      }
    })();
    return disposing;
  }

  return { agent, startup, dispose, setOnDisposed: (observer) => { hooks.onDisposed = typeof observer === 'function' ? observer : () => {}; } };
}

/* ------------------------------------------------------------------ *
 * AgentFactory：create / resume
 * ------------------------------------------------------------------ */

function createFactory(hostCtx, graph, live) {
  const sessions = hostCtx.sessions;
  const agents = hostCtx.agents;

  function persistenceBackend() {
    try {
      return hostCtx.get('sessionPersistence');
    } catch {
      return undefined;
    }
  }

  async function openStoredSession(session, signal) {
    const backend = persistenceBackend();
    if (backend === undefined) return undefined;
    const creating = backend.create(session.header, {
      inheritedEventCount: session.inheritedEventCount,
      ...(signal === undefined ? {} : { signal }),
    });
    if (signal === undefined) return { handle: await creating, storedCount: 0 };
    try {
      const handle = await abortable(creating, signal, `${PLUGIN_PREFIX}: persistence create`);
      return { handle, storedCount: 0 };
    } catch (error) {
      void Promise.resolve(creating).then((handle) => handle.close()).catch(() => {});
      throw error;
    }
  }

  function track(runtime) {
    const handle = { agent: runtime.agent, dispose: runtime.dispose };
    runtime.setOnDisposed(() => { live.delete(handle); });
    live.add(handle);
    return handle;
  }

  async function createAgent(ownerCtx, options = {}) {
    if (!options || typeof options !== 'object' || typeof options.sessionId !== 'string' || options.sessionId.length === 0) {
      throw new TypeError(`${PLUGIN_PREFIX}: createAgent requires options.sessionId`);
    }
    if (options.signal?.aborted) throw toError(options.signal.reason, `${PLUGIN_PREFIX}: create aborted`);
    const session = sessions.prepare(options.sessionId, {
      ...options.seed === undefined ? {} : { seed: options.seed },
      ...options.meta === undefined ? {} : { meta: options.meta },
      ...options.inheritedEventCount === undefined ? {} : { inheritedEventCount: options.inheritedEventCount },
    });
    let stored;
    try {
      stored = await openStoredSession(session, options.signal);
      const runtime = createAgentRuntime({
        hostCtx,
        graph,
        session,
        stored,
        agentOptions: options.agentOptions ?? {},
        seedEvents: options.seed === undefined ? [] : [...options.seed],
      });
      const handle = track(runtime);
      await runtime.startup('startup', options.signal, options.setup);
      return handle;
    } catch (error) {
      await stored?.handle.close().catch(() => {});
      throw error;
    }
  }

  async function resume(ownerCtx, options = {}) {
    if (!options || typeof options !== 'object' || typeof options.resumeSessionId !== 'string' || options.resumeSessionId.length === 0) {
      throw new TypeError(`${PLUGIN_PREFIX}: resume requires options.resumeSessionId`);
    }
    const backend = persistenceBackend();
    if (backend === undefined) {
      throw new Error(`${PLUGIN_PREFIX}: cannot resume session "${options.resumeSessionId}": session persistence is not configured`);
    }
    if (options.signal?.aborted) throw toError(options.signal.reason, `${PLUGIN_PREFIX}: resume aborted`);
    const handle = await abortable(
      backend.open(options.resumeSessionId, 'write', options.signal === undefined ? undefined : { signal: options.signal }),
      options.signal,
      `${PLUGIN_PREFIX}: persistence open`,
    );
    let session;
    let stored;
    try {
      const cold = await abortable(handle.read(0, undefined, options.signal === undefined ? undefined : { signal: options.signal }), options.signal, `${PLUGIN_PREFIX}: persistence read`);
      const persisted = [...cold.events];
      const closers = buildInterruptedClosers(persisted, persisted.length);
      const seedEvents = [...persisted, ...closers];
      session = sessions.prepare(options.resumeSessionId, {
        seed: seedEvents,
        meta: structuredClone(handle.header),
        inheritedEventCount: handle.inheritedEventCount,
        eventState: cold.eventState,
      });
      stored = { handle, storedCount: persisted.length };
      const runtime = createAgentRuntime({
        hostCtx,
        graph,
        session,
        stored,
        agentOptions: options.agentOptions ?? {},
        seedEvents,
      });
      const resumed = track(runtime);
      await runtime.startup('resume', options.signal, options.setup);
      return resumed;
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  return { createAgent, resume };
}

/* ------------------------------------------------------------------ *
 * 插件入口
 * ------------------------------------------------------------------ */

export function apply(ctx, config = {}) {
  if (typeof ctx.agents?.setFactory !== 'function') {
    throw new Error(`${PLUGIN_PREFIX}: ctx.agents.setFactory unavailable; cannot replace agent-loop`);
  }
  const maxSteps = config && Number.isInteger(config.maxSteps) ? config.maxSteps : undefined;
  const graph = buildEmulatRxGraph(maxSteps === undefined ? {} : { maxSteps });
  const live = new Set();
  const factory = createFactory(ctx, graph, live);
  ctx.effect(() => {
    const disposeFactory = ctx.agents.setFactory(factory);
    return () => {
      for (const handle of [...live]) {
        try {
          void handle.dispose();
        } catch {
          // 工厂拆除期间的单次释放失败由该句柄自己的 dispose 报告。
        }
      }
      if (typeof disposeFactory === 'function') disposeFactory();
    };
  }, `${PLUGIN_PREFIX}.setFactory()`);
  return { graph, factory };
}
