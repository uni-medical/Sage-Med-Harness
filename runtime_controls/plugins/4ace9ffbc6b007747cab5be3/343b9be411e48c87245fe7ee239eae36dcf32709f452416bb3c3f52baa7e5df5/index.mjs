// LOCKED: false
// LOCKED: false
/**
 * Popper 序贯证伪编排器：`@deepseek-ai/dsh-agent-loop` 的替换 AgentFactory。
 *
 * 依据论文的外层循环：设计 h0/h1 与证伪实验 → 相关性门控（τ）→ 执行取得单个 p 值 →
 * 失败重试并进入失败集 → e = κ·p^(κ-1) 累乘 → 累计 E ≥ 1/α 或达到 maxTests 停止 → 汇总。
 *
 * 本实现向真实 DSH 宿主注册 AgentFactory，因此：
 * - Agent 持有真实 Session（可持久化、可用 resumeSessionId 恢复），发布到 ctx.agents；
 * - 每次模型请求都写入真实 turn/step 事件边界，回合结束写入完整证伪证据；
 * - 模型请求由 ctx.llm 发出，p 值、累计 e-value 与停止原因来自真实响应而非提示词模板。
 */
import { randomUUID } from 'node:crypto';

export const name = 'popper-sequential-falsification-orchestrator';
export const inject = ['agents', 'sessions', 'llm'];

const DEFAULTS = {
  alpha: 0.1,
  kappa: 0.5,
  maxTests: 5,
  maxRetries: 2,
  relevanceThreshold: 0.7,
  maxStepsPerExecution: 12,
  executionTimeoutMs: 120000,
};

// ---------------------------------------------------------------------------
// Pure logic (exported for independent node:test assertions)
// ---------------------------------------------------------------------------

export function normalizeConfig(config = {}) {
  const out = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) {
    if (config[key] !== undefined && config[key] !== null) out[key] = config[key];
  }
  if (!(out.alpha > 0 && out.alpha < 1)) {
    throw new Error(`alpha must be in (0,1), got ${out.alpha}`);
  }
  if (!(out.kappa > 0 && out.kappa < 1)) {
    throw new Error(`kappa must be in (0,1), got ${out.kappa}`);
  }
  if (!Number.isInteger(out.maxTests) || out.maxTests < 1) {
    throw new Error(`maxTests must be a positive integer, got ${out.maxTests}`);
  }
  if (!Number.isInteger(out.maxRetries) || out.maxRetries < 0) {
    throw new Error(`maxRetries must be a non-negative integer, got ${out.maxRetries}`);
  }
  if (!(out.relevanceThreshold >= 0 && out.relevanceThreshold <= 1)) {
    throw new Error(`relevanceThreshold must be in [0,1], got ${out.relevanceThreshold}`);
  }
  return out;
}

// p-to-e calibrator from Vovk & Wang (2021): e = kappa * p^(kappa - 1)
export function pToE(p, kappa) {
  if (typeof p !== 'number' || Number.isNaN(p)) {
    throw new Error(`p must be a number, got ${p}`);
  }
  if (p < 0 || p > 1) {
    throw new Error(`p must be in [0,1], got ${p}`);
  }
  if (!(kappa > 0 && kappa < 1)) {
    throw new Error(`kappa must be in (0,1), got ${kappa}`);
  }
  if (p === 0) return Number.POSITIVE_INFINITY;
  return kappa * Math.pow(p, kappa - 1);
}

export function aggregateEValues(eValues) {
  if (!Array.isArray(eValues)) throw new Error('eValues must be an array');
  let acc = 1;
  for (const e of eValues) {
    if (typeof e !== 'number' || Number.isNaN(e) || e < 0) {
      throw new Error(`invalid e-value: ${e}`);
    }
    acc *= e;
  }
  return acc;
}

export function shouldStop({ cumulativeE, alpha, testsRun, maxTests }) {
  if (typeof cumulativeE !== 'number' || Number.isNaN(cumulativeE)) {
    throw new Error('cumulativeE must be a number');
  }
  if (!(alpha > 0 && alpha < 1)) throw new Error('alpha must be in (0,1)');
  if (!Number.isInteger(testsRun) || testsRun < 0) throw new Error('testsRun must be a non-negative integer');
  if (!Number.isInteger(maxTests) || maxTests < 1) throw new Error('maxTests must be a positive integer');
  if (cumulativeE >= 1 / alpha) return { stop: true, reason: 'evidence-threshold' };
  if (testsRun >= maxTests) return { stop: true, reason: 'budget-exhausted' };
  return { stop: false, reason: 'continue' };
}

export function relevanceGate(score, threshold) {
  if (typeof score !== 'number' || Number.isNaN(score)) {
    throw new Error('relevance score must be a number');
  }
  if (score < 0 || score > 1) throw new Error('relevance score must be in [0,1]');
  if (!(threshold >= 0 && threshold <= 1)) throw new Error('threshold must be in [0,1]');
  return score >= threshold;
}

export function classifyExecutionOutcome(result) {
  if (!result || typeof result !== 'object') {
    return { ok: false, kind: 'malformed-result' };
  }
  if (result.error) return { ok: false, kind: 'execution-error', detail: String(result.error) };
  const p = result.pValue;
  if (typeof p !== 'number' || Number.isNaN(p) || p < 0 || p > 1) {
    return { ok: false, kind: 'invalid-p-value', detail: String(p) };
  }
  return { ok: true, kind: 'ok', pValue: p };
}

// Deterministic default design prompt builder (no model call).
export function buildDesignPrompt({ hypothesis, metadata, successes, failures, round }) {
  if (typeof hypothesis !== 'string' || hypothesis.trim() === '') {
    throw new Error('hypothesis must be a non-empty string');
  }
  const lines = [];
  lines.push(`Main hypothesis H: ${hypothesis}`);
  lines.push(`Round: ${round}`);
  lines.push('Available data metadata:');
  lines.push(JSON.stringify(metadata ?? {}, null, 2));
  lines.push('Previously successful falsification tests:');
  lines.push(JSON.stringify(successes ?? [], null, 2));
  lines.push('Previously failed falsification tests:');
  lines.push(JSON.stringify(failures ?? [], null, 2));
  lines.push('Produce a NEW falsification test that is non-redundant with the above.');
  lines.push('Return JSON: {name, description, nullHypothesis, altHypothesis, relevance}');
  return lines.join('\n');
}

/** 设计阶段请求：把零假设 H0/H1 与相关性打分要求带入真实模型上下文。 */
export function buildDesignRequestPrompt({ hypothesis, metadata, successes, failures, round }) {
  if (typeof hypothesis !== 'string' || hypothesis.trim() === '') {
    throw new Error('hypothesis must be a non-empty string');
  }
  return [
    '你是 Popper 序贯证伪编排器的设计阶段。请针对下面的真实假设，设计第 ' + round + ' 个可执行的证伪实验。',
    '',
    '真实用户假设：',
    hypothesis,
    '',
    '实验元数据：' + JSON.stringify(metadata ?? {}),
    '此前成功的证伪测试：' + JSON.stringify(successes ?? []),
    '此前失败的证伪测试：' + JSON.stringify(failures ?? []),
    '',
    '要求：',
    '1. 明确写出零假设（null hypothesis，记为 H0）与备择假设（H1）。',
    '2. 实验必须与前序测试不重复，并给出可执行的统计检验描述。',
    '3. 给出该实验对主假设的相关性打分 relevance（0 到 1 之间的小数，低于阈值将被门控拒绝）。',
    '',
    '只返回严格 JSON：{"name": string, "description": string, "nullHypothesis": string, "altHypothesis": string, "relevance": number}',
  ].join('\n');
}

/** 执行阶段请求：把 p-value 回报协议带入真实模型上下文。 */
export function buildExecuteRequestPrompt({ proposal, attempt }) {
  const name = typeof proposal?.name === 'string' ? proposal.name : '';
  const description = typeof proposal?.description === 'string' ? proposal.description : '';
  const nullHypothesis = typeof proposal?.nullHypothesis === 'string' ? proposal.nullHypothesis : '（H0 未给出）';
  const altHypothesis = typeof proposal?.altHypothesis === 'string' ? proposal.altHypothesis : '（H1 未给出）';
  return [
    '你是 Popper 序贯证伪编排器的执行阶段。请执行下面已通过相关性门控的证伪实验，并回报统计证据。',
    '',
    '实验名：' + name,
    '实验描述：' + description,
    '零假设 H0：' + nullHypothesis,
    '备择假设 H1：' + altHypothesis,
    '执行尝试：第 ' + attempt + ' 次',
    '',
    '要求：按实验描述计算该实验的 p-value（H0 成立时观察到当前或更强结果的概率），必须给出单个 0 到 1 之间的数值。',
    '只返回严格 JSON：{"pValue": number, "p": number, "summary": string}',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Orchestrator core (pure-ish; takes injected callbacks)
// ---------------------------------------------------------------------------

export async function runSequentialFalsification({
  hypothesis,
  metadata,
  config,
  design,
  execute,
  onRound,
  signal,
}) {
  const cfg = normalizeConfig(config);
  const successes = [];
  const failures = [];
  const eValues = [];
  let cumulativeE = 1;
  let round = 0;
  let stop = { stop: false, reason: 'continue' };

  while (!stop.stop) {
    if (signal?.aborted) {
      stop = { stop: true, reason: 'aborted' };
      break;
    }
    round += 1;
    const proposal = await design({
      hypothesis,
      metadata,
      successes: successes.slice(),
      failures: failures.slice(),
      round,
    });
    if (!proposal || typeof proposal !== 'object') {
      failures.push({ round, reason: 'malformed-proposal' });
      if (onRound) onRound({ round, phase: 'malformed-proposal' });
      stop = shouldStop({ cumulativeE, alpha: cfg.alpha, testsRun: round, maxTests: cfg.maxTests });
      continue;
    }
    const relScore = typeof proposal.relevance === 'number' ? proposal.relevance : 0;
    if (!relevanceGate(relScore, cfg.relevanceThreshold)) {
      failures.push({ round, reason: 'relevance-rejected', proposal });
      if (onRound) onRound({ round, phase: 'relevance-rejected', proposal });
      stop = shouldStop({ cumulativeE, alpha: cfg.alpha, testsRun: round, maxTests: cfg.maxTests });
      continue;
    }
    let attempt = 0;
    let outcome = null;
    while (attempt <= cfg.maxRetries) {
      attempt += 1;
      const raw = await execute({ proposal, attempt, signal });
      outcome = classifyExecutionOutcome(raw);
      if (outcome.ok) break;
    }
    if (!outcome || !outcome.ok) {
      failures.push({ round, reason: outcome?.kind ?? 'unknown', proposal });
      if (onRound) onRound({ round, phase: 'execution-failed', proposal, outcome });
      stop = shouldStop({ cumulativeE, alpha: cfg.alpha, testsRun: round, maxTests: cfg.maxTests });
      continue;
    }
    const e = pToE(outcome.pValue, cfg.kappa);
    eValues.push(e);
    cumulativeE = aggregateEValues(eValues);
    successes.push({ round, proposal, pValue: outcome.pValue, eValue: e });
    if (onRound) onRound({ round, phase: 'executed', proposal, pValue: outcome.pValue, eValue: e, cumulativeE });
    stop = shouldStop({ cumulativeE, alpha: cfg.alpha, testsRun: round, maxTests: cfg.maxTests });
  }

  return {
    hypothesis,
    rounds: round,
    successes,
    failures,
    eValues,
    cumulativeE,
    alpha: cfg.alpha,
    validated: cumulativeE >= 1 / cfg.alpha,
    stopReason: stop.reason,
  };
}

// ---------------------------------------------------------------------------
// Message / proposal / p-value parsing helpers
// ---------------------------------------------------------------------------

/** 构造真实用户消息（宿主 llm 请求与 Session 事件都使用同一形状）。 */
export function userMessage(text) {
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}

function messageText(message) {
  if (typeof message === 'string') return message;
  if (!message || typeof message !== 'object') return '';
  if (Array.isArray(message.content)) {
    return message.content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
  }
  if (typeof message.text === 'string') return message.text;
  return '';
}

/** 把用户输入规范化为原生 UserMessage；无法识别返回 null。 */
export function toUserMessage(input) {
  if (typeof input === 'string') {
    if (input.trim() === '') return null;
    return { id: randomUUID(), role: 'user', content: [{ type: 'text', text: input }], source: { kind: 'user' } };
  }
  if (!input || typeof input !== 'object') return null;
  const id = typeof input.id === 'string' && input.id !== '' ? input.id : randomUUID();
  if (Array.isArray(input.content)) {
    return { id, role: 'user', content: input.content, source: input.source ?? { kind: 'user' } };
  }
  const text = extractHypothesis(input);
  if (text === null) return null;
  return { id, role: 'user', content: [{ type: 'text', text }], source: input.source ?? { kind: 'user' } };
}

export function extractHypothesis(input) {
  if (typeof input === 'string') return input.trim() || null;
  if (input && typeof input === 'object') {
    if (typeof input.hypothesis === 'string') return input.hypothesis.trim() || null;
    if (typeof input.text === 'string') return input.text.trim() || null;
  }
  return null;
}

export function extractPValue(reply) {
  if (typeof reply === 'number') return reply;
  if (reply && typeof reply === 'object') {
    if (typeof reply.pValue === 'number') return reply.pValue;
    if (typeof reply.p === 'number') return reply.p;
  }
  if (typeof reply === 'string') {
    const m = reply.match(/\bp[\s_-]*(?:value)?\s*(?:<=|<|=|:)\s*([0-9]*\.?[0-9]+(?:[eE][+-]?[0-9]+)?)/i);
    if (m) {
      const v = Number(m[1]);
      if (!Number.isNaN(v)) return v;
    }
  }
  return null;
}

/** 从模型文本中提取第一个 JSON 对象（允许被解释性文字包裹）。 */
export function findJsonObject(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (trimmed === '') return null;
  const candidates = [trimmed];
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

export function parseJsonObject(text) {
  return findJsonObject(text);
}

function firstNumber(object, keys) {
  if (!object || typeof object !== 'object') return null;
  for (const key of keys) {
    const value = object[key];
    if (typeof value === 'number' && !Number.isNaN(value)) return value;
  }
  return null;
}

export function pickPValue(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return extractPValue(value);
  return firstNumber(value, ['pValue', 'p', 'p_value', 'pvalue']);
}

export function pickRelevance(value) {
  return firstNumber(value, ['relevance', 'relevanceScore', 'relevance_score']);
}

/** 规范化模型给出的设计提案；缺少零假设/描述/相关性时返回 null（由循环计入失败集）。 */
export function normalizeProposal(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name : 'unnamed-falsification-test';
  const description = typeof raw.description === 'string' ? raw.description : '';
  if (description.trim() === '') return null;
  const nullHypothesis = typeof raw.nullHypothesis === 'string' ? raw.nullHypothesis : null;
  const altHypothesis =
    typeof raw.altHypothesis === 'string'
      ? raw.altHypothesis
      : typeof raw.alternateHypothesis === 'string'
        ? raw.alternateHypothesis
        : null;
  if (nullHypothesis === null || altHypothesis === null) return null;
  const relevance = pickRelevance(raw);
  if (relevance === null) return null;
  return { name, description, nullHypothesis, altHypothesis, relevance };
}

/** 恢复会话时补齐未闭合的回合边界，使历史日志保持可继续驱动。 */
export function interruptedTurnClosers(events) {
  if (!Array.isArray(events)) return [];
  let openTurn = null;
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    if (event.type === 'turn/start') openTurn = typeof event.data?.turn === 'number' ? event.data.turn : null;
    else if (event.type === 'turn/end') openTurn = null;
  }
  if (openTurn === null) return [];
  return [
    {
      type: 'turn/end',
      seq: events.length,
      time: Date.now(),
      data: { turn: openTurn, reason: { kind: 'interrupted' } },
    },
  ];
}

function normalizeMeta(meta) {
  const out = meta && typeof meta === 'object' && !Array.isArray(meta) ? { ...meta } : {};
  if (typeof out.cwd !== 'string' || out.cwd === '') out.cwd = process.cwd();
  return out;
}

// ---------------------------------------------------------------------------
// Native inbox (next-turn / next-step pending input)
// ---------------------------------------------------------------------------

const INBOX_TARGETS = new Set(['next-turn', 'next-step']);

function requireTarget(target) {
  if (typeof target !== 'string' || !INBOX_TARGETS.has(target)) {
    throw new Error(`inbox target must be "next-turn" or "next-step", got ${String(target)}`);
  }
  return target;
}

function createInbox() {
  const lists = { 'next-turn': [], 'next-step': [] };
  const locate = (messageId) => {
    for (const target of INBOX_TARGETS) {
      const index = lists[target].findIndex((message) => message.id === messageId);
      if (index >= 0) return { target, index };
    }
    return undefined;
  };
  return {
    lists,
    inbox: {
      get nextTurn() {
        return lists['next-turn'];
      },
      get nextStep() {
        return lists['next-step'];
      },
      get state() {
        return { 'next-turn': lists['next-turn'].slice(), 'next-step': lists['next-step'].slice() };
      },
      append(target, ...messages) {
        lists[requireTarget(target)].push(...messages);
        return messages.length;
      },
      prepend(target, ...messages) {
        lists[requireTarget(target)].unshift(...messages);
        return messages.length;
      },
      replace(messageId, message) {
        const found = locate(messageId);
        if (found === undefined) return false;
        lists[found.target][found.index] = message;
        return true;
      },
      remove(messageId) {
        const found = locate(messageId);
        if (found === undefined) return false;
        lists[found.target].splice(found.index, 1);
        return true;
      },
      splice(target, start, deleteCount, inserted = []) {
        return lists[requireTarget(target)].splice(start, deleteCount, ...inserted);
      },
      clear() {
        const removed = [...lists['next-turn'], ...lists['next-step']];
        lists['next-turn'].length = 0;
        lists['next-step'].length = 0;
        return removed;
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Agent: real Session, real turn/step boundaries, real Popper rounds
// ---------------------------------------------------------------------------

function createPopperAgent({ hostCtx, ownerCtx, session, stored, agentOptions, config }) {
  const id = session.id;
  const { inbox, lists } = createInbox();
  const idleWaiters = [];
  const wakeTickets = [];
  const route = {
    provider: typeof agentOptions.provider === 'string' ? agentOptions.provider : undefined,
    model: typeof agentOptions.model === 'string' ? agentOptions.model : undefined,
    reasoningEffort: agentOptions.reasoningEffort,
    maxTokens: Number.isInteger(agentOptions.maxTokens) && agentOptions.maxTokens > 0 ? agentOptions.maxTokens : 1024,
  };
  let status = 'idle';
  let driverRunning = false;
  let maintenanceDepth = 0;
  let latchWake = false;
  let closed = false;
  let abortController = null;
  let turnCursor = null;
  let stepCursor = 0;
  let requestHeaderLogged = false;
  let loggedHeader = null;

  // 原生回合要求每次真实请求前记录 request/header；该事件同时是恢复与投影的依据。
  async function logRequestHeader(selection) {
    if (!session || typeof session.append !== 'function') return;
    const base = {
      config: {
        provider: selection.provider,
        model: selection.model,
        ...(route.maxTokens === undefined ? {} : { maxTokens: route.maxTokens }),
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      },
    };
    let header = base;
    try {
      const { canonicalHeader } = await import('@deepseek-ai/dsh-session');
      if (typeof canonicalHeader === 'function') header = canonicalHeader(base);
    } catch {
      /* 独立探测目录没有宿主运行时依赖时保留等价的最小头部 */
    }
    const baseline = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined;
    const same = loggedHeader !== null && JSON.stringify(loggedHeader) === JSON.stringify(header);
    if (!requestHeaderLogged) {
      session.append('request/header', { header, reason: baseline === undefined ? 'initial' : 'resume' });
    } else if (!same) {
      session.append('request/header', { header, reason: 'change' });
    } else {
      return;
    }
    requestHeaderLogged = true;
    loggedHeader = header;
  }

  const agent = {
    id,
    session,
    ctx: ownerCtx,
    options: agentOptions,
    inbox,
    model: {
      current() {
        if (route.provider === undefined || route.model === undefined) return undefined;
        return {
          provider: route.provider,
          model: route.model,
          ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
        };
      },
      select(selection) {
        if (!selection || typeof selection !== 'object') throw new Error('model selection must be an object');
        if (typeof selection.provider !== 'string' || selection.provider === '') throw new Error('model selection requires provider');
        if (typeof selection.model !== 'string' || selection.model === '') throw new Error('model selection requires model');
        route.provider = selection.provider;
        route.model = selection.model;
        route.reasoningEffort = selection.reasoningEffort;
        return agent.model.current();
      },
    },
    get status() {
      return status;
    },
    get disposed() {
      return closed;
    },
    send(message, target = 'next-turn', wakeup = true) {
      deliver(message, target, wakeup);
    },
    followup(message) {
      deliver(message, 'next-turn', true);
    },
    steer(message) {
      deliver(message, 'next-step', true);
    },
    inject(message) {
      deliver(message, 'next-step', false);
    },
    cancel(cause) {
      cancelDriver(cause);
    },
    runMaintenance(job) {
      return maintain(job);
    },
    whenIdle() {
      return idle();
    },
  };

  function deliver(message, target, wakeup) {
    if (closed) return;
    const key = requireTarget(target);
    const normalized = toUserMessage(message);
    if (normalized === null) return;
    lists[key].push(normalized);
    if (wakeup) wake();
  }

  function wake() {
    if (closed) return;
    if (maintenanceDepth > 0) {
      latchWake = true;
      return;
    }
    if (wakeTickets.length === 0) wakeTickets.push({ at: Date.now() });
    if (!driverRunning) startDriver();
  }

  function startDriver() {
    driverRunning = true;
    status = 'running';
    queueMicrotask(() => {
      void drive().catch(() => {});
    });
  }

  function cancelDriver(cause) {
    const reason = cause && typeof cause === 'object' ? cause : { kind: 'user' };
    lists['next-turn'].length = 0;
    lists['next-step'].length = 0;
    wakeTickets.length = 0;
    latchWake = false;
    if (abortController !== null) abortController.abort(reason);
  }

  function idle() {
    if (!driverRunning && maintenanceDepth === 0) return Promise.resolve();
    return new Promise((resolve) => {
      idleWaiters.push(resolve);
    });
  }

  async function maintain(job) {
    if (typeof job !== 'function') throw new Error('runMaintenance requires a job function');
    maintenanceDepth += 1;
    try {
      return await job(abortController?.signal);
    } finally {
      maintenanceDepth -= 1;
      if (maintenanceDepth === 0) {
        const replay = latchWake && !closed;
        latchWake = false;
        if (replay && wakeTickets.length > 0 && !driverRunning) startDriver();
        if (!driverRunning) {
          for (const resolve of idleWaiters.splice(0)) resolve();
        }
      }
    }
  }

  // 发布前：会话事件尚未经过 session/event 路由，句柄 append 是唯一落盘途径。
  async function storePreAnnounce() {
    if (stored === undefined) return;
    const suffix = session.snapshotEvents(stored.storedCount);
    if (suffix.length === 0) return;
    await stored.handle.append(suffix);
    stored.storedCount += suffix.length;
  }

  // 发布后：宿主持久化后端按 session/event 路由事件，此处只请求一次持久化屏障，
  // 不能再手动 append，否则会与路由批次产生 seq 冲突。
  async function checkpoint() {
    const flush = hostCtx.sessions?.flush;
    if (typeof flush !== 'function') return;
    try {
      await flush.call(hostCtx.sessions, session);
    } catch {
      /* 持久化屏障失败不改变回合结果；dispose 时 close() 会再次排空 */
    }
  }

  async function drive() {
    const controller = new AbortController();
    abortController = controller;
    try {
      while (!closed && wakeTickets.length > 0) {
        wakeTickets.shift();
        await runTurn(controller.signal);
      }
    } finally {
      driverRunning = false;
      abortController = null;
      status = 'idle';
      await checkpoint();
      const replay = latchWake && !closed;
      latchWake = false;
      if (replay && wakeTickets.length > 0) startDriver();
      for (const resolve of idleWaiters.splice(0)) resolve();
    }
  }

  function nextTurnNumber() {
    if (turnCursor === null) {
      let last = 0;
      try {
        const boundary = hostCtx.agents.turnBoundaryOf(session);
        if (boundary && Number.isInteger(boundary.lastTurn)) last = boundary.lastTurn;
      } catch {
        /* fall back to the live log below */
      }
      for (const event of session.log) {
        if (event?.type === 'turn/start' && Number.isInteger(event.data?.turn) && event.data.turn > last) {
          last = event.data.turn;
        }
      }
      turnCursor = last;
    }
    turnCursor += 1;
    return turnCursor;
  }

  async function complete(prompt, signal) {
    const selection = agent.model.current();
    if (selection === undefined) {
      throw new Error('popper-orchestrator: no model route configured (agentOptions.provider/model)');
    }
    const request = {
      provider: selection.provider,
      model: selection.model,
      messages: [userMessage(prompt)],
      maxTokens: route.maxTokens,
      sessionId: id,
      ...(signal === undefined ? {} : { signal }),
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    };
    const stream = hostCtx.llm.stream(request);
    let text = '';
    for await (const chunk of stream) {
      if (!chunk || typeof chunk !== 'object') continue;
      const type = typeof chunk.type === 'string' ? chunk.type : '';
      if (type === 'reasoning-delta' || type === 'reasoning') continue;
      if (type === 'text-delta' || type === 'text') {
        if (typeof chunk.text === 'string') text += chunk.text;
        else if (typeof chunk.delta === 'string') text += chunk.delta;
      } else if (type === '' && typeof chunk.text === 'string') {
        text += chunk.text;
      }
    }
    return { text };
  }

  async function modelStep(prompt, signal) {
    const turn = turnCursor ?? 0;
    stepCursor += 1;
    const step = stepCursor;
    const selection = agent.model.current();
    if (selection !== undefined) await logRequestHeader(selection);
    session.append('step/start', { turn, step });
    try {
      return await complete(prompt, signal);
    } finally {
      session.append('step/end', { turn, step });
    }
  }

  async function designRound({ hypothesis, metadata, successes, failures, round }, signal) {
    const prompt = buildDesignRequestPrompt({ hypothesis, metadata, successes, failures, round });
    const { text } = await modelStep(prompt, signal);
    return normalizeProposal(parseJsonObject(text));
  }

  async function executeRound({ proposal, attempt, signal }) {
    const prompt = buildExecuteRequestPrompt({ proposal, attempt });
    const { text } = await modelStep(prompt, signal);
    const parsed = parseJsonObject(text);
    const pValue = parsed === null ? extractPValue(text) : pickPValue(parsed);
    if (pValue === null) return { error: 'no-p-value' };
    return { pValue };
  }

  async function runTurn(signal) {
    const turn = nextTurnNumber();
    stepCursor = 0;
    session.append('turn/start', { turn });
    let reason = { kind: 'completed' };
    let record = null;
    try {
      const claimed = [...lists['next-turn'].splice(0), ...lists['next-step'].splice(0)];
      const hypothesis = claimed.map(messageText).join('\n').trim();
      if (hypothesis === '') {
        record = { hypothesis: '', rounds: 0, cumulativeE: 1, alpha: config.alpha, stopReason: 'empty-input' };
      } else if (signal.aborted) {
        reason = { kind: 'aborted' };
        record = { hypothesis, rounds: 0, cumulativeE: 1, alpha: config.alpha, stopReason: 'aborted' };
      } else {
        record = await runSequentialFalsification({
          hypothesis,
          metadata: { agentId: id },
          config,
          signal,
          design: (args) => designRound(args, signal),
          execute: (args) => executeRound({ ...args, signal }),
        });
      }
    } catch (error) {
      reason = { kind: signal.aborted ? 'aborted' : 'failed' };
      record = {
        hypothesis: record?.hypothesis ?? '',
        rounds: record?.rounds ?? 0,
        cumulativeE: record?.cumulativeE ?? 1,
        alpha: config.alpha,
        stopReason: signal.aborted ? 'aborted' : 'error',
        error: String(error?.message ?? error),
      };
    } finally {
      session.append('turn/end', { turn, reason, ...(record === null ? {} : { popper: record }) });
      await checkpoint();
    }
    return record;
  }

  return { agent, cancel: cancelDriver, whenIdle: idle, checkpoint, storePreAnnounce, markClosed: () => (closed = true) };
}

// ---------------------------------------------------------------------------
// AgentFactory
// ---------------------------------------------------------------------------

async function publish(hostCtx, ownerCtx, { session, stored, agentOptions, config, source }) {
  const instance = createPopperAgent({ hostCtx, ownerCtx, session, stored, agentOptions, config });
  const { agent } = instance;
  let detachSession;
  let detachAgent;
  let tearingDown = null;
  const dispose = () => {
    tearingDown ??= (async () => {
      instance.markClosed();
      instance.cancel({ kind: 'disposed' });
      await instance.whenIdle();
      await instance.checkpoint();
      await stored?.handle.close().catch(() => {});
      try {
        detachAgent?.();
      } finally {
        detachSession?.();
      }
    })();
    return tearingDown;
  };
  try {
    await instance.storePreAnnounce();
    detachSession = hostCtx.sessions.enter(session);
    hostCtx.sessions.announce(session);
    detachAgent = hostCtx.agents.enter(agent);
    await hostCtx.agents.announce(agent, source);
    return { agent, dispose };
  } catch (error) {
    await dispose().catch(() => {});
    throw error;
  }
}

async function createAgent(hostCtx, ownerCtx, options, config) {
  const sessionId = options?.sessionId ?? randomUUID();
  const session = hostCtx.sessions.prepare(sessionId, { meta: normalizeMeta(options?.meta) });
  const persistence = typeof hostCtx.get === 'function' ? hostCtx.get('sessionPersistence') : undefined;
  let stored;
  if (persistence !== undefined) {
    const handle = await persistence.create(session.header, { inheritedEventCount: session.inheritedEventCount });
    stored = { handle, storedCount: 0 };
  }
  return publish(hostCtx, ownerCtx, {
    session,
    stored,
    agentOptions: options?.agentOptions ?? {},
    config,
    source: 'startup',
  });
}

async function resumeAgent(hostCtx, ownerCtx, options, config) {
  const persistence = typeof hostCtx.get === 'function' ? hostCtx.get('sessionPersistence') : undefined;
  if (persistence === undefined) {
    throw new Error('cannot resume: session persistence is not configured (load a dsh-session-persistence backend)');
  }
  const sessionId = options?.resumeSessionId;
  if (typeof sessionId !== 'string' || sessionId === '') throw new Error('cannot resume: resumeSessionId is required');
  const signal = options?.signal;
  const handle = await persistence.open(sessionId, 'write', signal === undefined ? {} : { signal });
  try {
    const cold = await handle.read(0, undefined, signal === undefined ? {} : { signal });
    const persisted = cold.events;
    const closers = interruptedTurnClosers(persisted);
    if (closers.length > 0) await handle.append(closers);
    const session = hostCtx.sessions.prepare(sessionId, {
      seed: [...persisted, ...closers],
      meta: structuredClone(handle.header),
      inheritedEventCount: handle.inheritedEventCount ?? 0,
      ...(cold.eventState === undefined ? {} : { eventState: cold.eventState }),
    });
    const stored = { handle, storedCount: persisted.length + closers.length };
    return await publish(hostCtx, ownerCtx, {
      session,
      stored,
      agentOptions: options?.agentOptions ?? {},
      config,
      source: 'resume',
    });
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config);
  const registry = ctx.agents;
  if (!registry || typeof registry.setFactory !== 'function') {
    throw new Error('popper-orchestrator requires ctx.agents with setFactory');
  }
  const factory = {
    createAgent(ownerCtx, options) {
      return createAgent(ctx, ownerCtx, options, cfg);
    },
    resume(ownerCtx, options) {
      return resumeAgent(ctx, ownerCtx, options, cfg);
    },
  };
  return registry.setFactory(factory);
}