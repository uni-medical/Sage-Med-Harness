// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'polaris-constellation-orchestrator';
export const inject = ['systemPrompt'];

const PREFIX = 'polarisOrchestrator';

/**
 * Default constellation. A profile that does not pass an explicit `agents`
 * array still gets one sync and one async support agent, so the declared
 * sync/async dispatch modes are actually exercisable (and never silently
 * degrade into an empty constellation).
 */
const DEFAULT_AGENTS = [
  { id: 'labs', mode: 'sync', ttlTurns: 2, priority: 2 },
  { id: 'nutrition', mode: 'async', ttlTurns: 2, priority: 1 },
];

const SUPPORT_EMIT_TOOL = `${PREFIX}_support_emit`;

/* ------------------------------------------------------------------ *
 * 纯逻辑层（可独立测试，无副作用、无 IO）
 * ------------------------------------------------------------------ */

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertString(v, label) {
  if (typeof v !== 'string') {
    throw new TypeError(`${label} must be a string`);
  }
  return v;
}

function assertNonEmptyString(v, label) {
  assertString(v, label);
  if (v.length === 0) {
    throw new RangeError(`${label} must be a non-empty string`);
  }
  return v;
}

function assertNonNegativeInt(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new RangeError(`${label} must be a non-negative integer`);
  }
  return v;
}

/**
 * 规范化支持 agent 描述。
 * spec: { id, mode?: 'sync'|'async', ttlTurns?: number, priority?: number }
 */
export function normalizeAgentSpec(spec) {
  if (!isPlainObject(spec)) {
    throw new TypeError('agent spec must be an object');
  }
  const id = assertNonEmptyString(spec.id, 'agent spec id');
  const mode = spec.mode === undefined ? 'sync' : spec.mode;
  if (mode !== 'sync' && mode !== 'async') {
    throw new RangeError(`agent spec mode must be 'sync' or 'async', got ${String(mode)}`);
  }
  const ttlTurns = spec.ttlTurns === undefined ? 2 : spec.ttlTurns;
  assertNonNegativeInt(ttlTurns, 'agent spec ttlTurns');
  const priority = spec.priority === undefined ? 0 : spec.priority;
  if (typeof priority !== 'number' || !Number.isFinite(priority)) {
    throw new RangeError('agent spec priority must be a finite number');
  }
  return { id, mode, ttlTurns, priority };
}

/**
 * 构造支持 agent 提示（对应 CreateSupportAgentPrompt）。
 * 纯函数：只做确定性字符串拼装，不调用模型。
 */
export function buildSupportPrompt(agentSpec, history, state) {
  const spec = normalizeAgentSpec(agentSpec);
  if (!Array.isArray(history)) {
    throw new TypeError('history must be an array');
  }
  if (!isPlainObject(state)) {
    throw new TypeError('state must be an object');
  }
  const lines = [];
  lines.push(`[support-agent:${spec.id}]`);
  lines.push('task: inspect the conversation and emit structured fields');
  lines.push('history:');
  if (history.length === 0) {
    lines.push('  (empty)');
  } else {
    for (const turn of history) {
      if (!isPlainObject(turn)) {
        throw new TypeError('history entries must be objects');
      }
      const u = typeof turn.user === 'string' ? turn.user : '';
      const r = typeof turn.response === 'string' ? turn.response : '';
      lines.push(`  user: ${u}`);
      lines.push(`  assistant: ${r}`);
    }
  }
  lines.push('state:');
  const keys = Object.keys(state).sort();
  if (keys.length === 0) {
    lines.push('  (empty)');
  } else {
    for (const k of keys) {
      lines.push(`  ${k}=${JSON.stringify(state[k])}`);
    }
  }
  return lines.join('\n');
}

/**
 * 合并单个支持 agent 的结构化输出到状态（对应 UpdateState）。
 * 输出形如 { fields: {k: v}, tasks: [{key, text, ttlTurns?}] }
 * 返回新状态对象，不修改入参。
 */
export function mergeState(state, output) {
  if (!isPlainObject(state)) {
    throw new TypeError('state must be an object');
  }
  if (!isPlainObject(output)) {
    throw new TypeError('support agent output must be an object');
  }
  const next = { ...state };
  const fields = output.fields === undefined ? {} : output.fields;
  if (!isPlainObject(fields)) {
    throw new TypeError('output.fields must be an object');
  }
  for (const k of Object.keys(fields)) {
    assertNonEmptyString(k, 'output field key');
    next[k] = fields[k];
  }
  return next;
}

/**
 * 从支持 agent 输出抽取短时任务（对应 ExtractTasks）。
 * 返回规范化任务数组；非法任务抛错。
 */
export function extractTasks(output, agentId, turn) {
  if (!isPlainObject(output)) {
    throw new TypeError('support agent output must be an object');
  }
  assertNonEmptyString(agentId, 'agentId');
  assertNonNegativeInt(turn, 'turn');
  const raw = output.tasks === undefined ? [] : output.tasks;
  if (!Array.isArray(raw)) {
    throw new TypeError('output.tasks must be an array');
  }
  const out = [];
  for (const t of raw) {
    if (!isPlainObject(t)) {
      throw new TypeError('task must be an object');
    }
    const key = assertNonEmptyString(t.key, 'task key');
    const text = assertNonEmptyString(t.text, 'task text');
    const ttlTurns = t.ttlTurns === undefined ? 2 : t.ttlTurns;
    assertNonNegativeInt(ttlTurns, 'task ttlTurns');
    out.push({ key, text, source: agentId, createdTurn: turn, ttlTurns });
  }
  return out;
}

/**
 * 过期任务清理（对应 garbage collection）。
 * 规则：
 *  1) 同一 key 只保留最新（createdTurn 最大）的一条；
 *  2) 丢弃 turn - createdTurn > ttlTurns 的任务；
 *  3) 结果按 priority 降序、createdTurn 降序、key 升序稳定排序。
 */
export function gcTasks(tasks, turn) {
  if (!Array.isArray(tasks)) {
    throw new TypeError('tasks must be an array');
  }
  assertNonNegativeInt(turn, 'turn');
  const latestByKey = new Map();
  for (const t of tasks) {
    if (!isPlainObject(t)) {
      throw new TypeError('task must be an object');
    }
    const key = assertNonEmptyString(t.key, 'task key');
    assertNonEmptyString(t.text, 'task text');
    assertNonNegativeInt(t.createdTurn, 'task createdTurn');
    assertNonNegativeInt(t.ttlTurns, 'task ttlTurns');
    const prev = latestByKey.get(key);
    if (!prev || t.createdTurn >= prev.createdTurn) {
      latestByKey.set(key, t);
    }
  }
  const kept = [];
  for (const t of latestByKey.values()) {
    if (turn - t.createdTurn > t.ttlTurns) continue;
    kept.push(t);
  }
  kept.sort((a, b) => {
    const pa = typeof a.priority === 'number' ? a.priority : 0;
    const pb = typeof b.priority === 'number' ? b.priority : 0;
    if (pb !== pa) return pb - pa;
    if (b.createdTurn !== a.createdTurn) return b.createdTurn - a.createdTurn;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  return kept;
}

/**
 * 构造主 agent 提示（对应 CreateLeadAgentPrompt）。
 * 纯函数：history + state + tasks -> 字符串。
 */
export function buildPrimaryPrompt(history, state, tasks) {
  if (!Array.isArray(history)) {
    throw new TypeError('history must be an array');
  }
  if (!isPlainObject(state)) {
    throw new TypeError('state must be an object');
  }
  if (!Array.isArray(tasks)) {
    throw new TypeError('tasks must be an array');
  }
  const lines = [];
  lines.push('[primary-agent]');
  lines.push('conversation:');
  if (history.length === 0) {
    lines.push('  (empty)');
  } else {
    for (const turn of history) {
      if (!isPlainObject(turn)) {
        throw new TypeError('history entries must be objects');
      }
      lines.push(`  user: ${typeof turn.user === 'string' ? turn.user : ''}`);
      lines.push(`  assistant: ${typeof turn.response === 'string' ? turn.response : ''}`);
    }
  }
  lines.push('state:');
  const keys = Object.keys(state).sort();
  if (keys.length === 0) {
    lines.push('  (empty)');
  } else {
    for (const k of keys) {
      lines.push(`  ${k}=${JSON.stringify(state[k])}`);
    }
  }
  lines.push('pending-tasks:');
  if (tasks.length === 0) {
    lines.push('  (none)');
  } else {
    for (const t of tasks) {
      lines.push(`  - [${t.source}] ${t.text}`);
    }
  }
  return lines.join('\n');
}

/**
 * 单回合编排计划（对应 Algorithm 1 的 3-17 行）。
 * 输入：
 *   { turn, history, state, agents, pendingTasks, outputs?: {agentId: output}, preempted?: boolean }
 * 输出：
 *   { turn, syncAgents, asyncAgents, supportPrompts, nextState, tasks, primaryPrompt, deferred }
 * 说明：
 *  - preempted=true 时本轮星座计算作废，返回空计划并保留原状态与任务（重启语义）。
 *  - 只有 outputs 中出现的 agent 才参与状态更新与任务抽取（异步 agent 本轮可能未返回）。
 */
export function planTurn(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('planTurn input must be an object');
  }
  const turn = assertNonNegativeInt(input.turn, 'turn');
  const history = input.history === undefined ? [] : input.history;
  if (!Array.isArray(history)) {
    throw new TypeError('history must be an array');
  }
  const state = input.state === undefined ? {} : input.state;
  if (!isPlainObject(state)) {
    throw new TypeError('state must be an object');
  }
  const agentsRaw = input.agents === undefined ? [] : input.agents;
  if (!Array.isArray(agentsRaw)) {
    throw new TypeError('agents must be an array');
  }
  const agents = agentsRaw.map(normalizeAgentSpec);
  const seen = new Set();
  for (const a of agents) {
    if (seen.has(a.id)) {
      throw new RangeError(`duplicate agent id: ${a.id}`);
    }
    seen.add(a.id);
  }
  const pendingTasks = input.pendingTasks === undefined ? [] : input.pendingTasks;
  if (!Array.isArray(pendingTasks)) {
    throw new TypeError('pendingTasks must be an array');
  }
  const outputs = input.outputs === undefined ? {} : input.outputs;
  if (!isPlainObject(outputs)) {
    throw new TypeError('outputs must be an object');
  }
  const preempted = input.preempted === true;

  if (preempted) {
    return {
      turn,
      preempted: true,
      syncAgents: [],
      asyncAgents: [],
      supportPrompts: {},
      nextState: { ...state },
      tasks: gcTasks(pendingTasks, turn),
      primaryPrompt: null,
      deferred: [],
    };
  }

  const syncAgents = agents.filter((a) => a.mode === 'sync').map((a) => a.id);
  const asyncAgents = agents.filter((a) => a.mode === 'async').map((a) => a.id);

  const supportPrompts = {};
  for (const a of agents) {
    supportPrompts[a.id] = buildSupportPrompt(a, history, state);
  }

  let nextState = { ...state };
  const collected = [];
  const deferred = [];

  for (const a of agents) {
    const out = outputs[a.id];
    if (out === undefined) {
      if (a.mode === 'async') {
        deferred.push(a.id);
      }
      continue;
    }
    nextState = mergeState(nextState, out);
    const tasks = extractTasks(out, a.id, turn);
    for (const t of tasks) {
      collected.push({ ...t, priority: a.priority });
    }
  }

  const merged = gcTasks([...pendingTasks, ...collected], turn);
  const primaryPrompt = buildPrimaryPrompt(history, nextState, merged);

  return {
    turn,
    preempted: false,
    syncAgents,
    asyncAgents,
    supportPrompts,
    nextState,
    tasks: merged,
    primaryPrompt,
    deferred,
  };
}

/* ------------------------------------------------------------------ *
 * 真实支持 agent 派发层
 * ------------------------------------------------------------------ */

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

/**
 * Resolve a support-agent dispatcher.
 *
 * Priority:
 *  1. per-call override (`dispatchTurn(..., { dispatch })`), used by tests and
 *     by hosts that already own a support-agent runtime;
 *  2. plugin config `dispatch(request)`;
 *  3. the built-in DSH agent dispatcher, which creates a real support Agent
 *     through `ctx.agents.create`, sends the deterministic support prompt, and
 *     collects the structured observation through a scope-registered emit tool.
 *
 * Returning `undefined` means the host has no agents registry, so real
 * dispatch is unavailable and callers must supply outputs explicitly.
 */
function resolveDispatcher(ctx, cfg, override) {
  if (typeof override === 'function') return override;
  if (typeof cfg.dispatch === 'function') return cfg.dispatch;
  const registry = ctx.agents;
  if (!registry || typeof registry.create !== 'function') return undefined;

  return async function dispatchWithDshAgent(request) {
    const captured = [];
    const supportSessionId = `${PREFIX}-support-${request.agentId}-${randomUUID()}`;
    const parent = typeof registry.get === 'function' ? registry.get(request.sessionId) : undefined;
    const cwd = cfg.cwd
      ?? (parent && parent.session && parent.session.header ? parent.session.header.cwd : undefined);
    const meta = { origin: 'subagent' };
    if (typeof cwd === 'string' && cwd.length > 0) meta.cwd = cwd;

    const handle = await registry.create({
      sessionId: supportSessionId,
      meta,
      ...(isPlainObject(cfg.agentOptions) ? { agentOptions: cfg.agentOptions } : {}),
      setup(agentCtx) {
        agentCtx.tools.register({
          name: SUPPORT_EMIT_TOOL,
          description:
            'Emit the structured observation for the Polaris orchestrator. '
            + 'Call exactly once with your fields and short-horizon tasks.',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              fields: {
                type: 'object',
                additionalProperties: true,
                description: 'Durable clinical/context fields to merge into shared state.',
              },
              tasks: {
                type: 'array',
                description: 'Short-horizon follow-up tasks for the primary agent.',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    key: { type: 'string' },
                    text: { type: 'string' },
                    ttlTurns: { type: 'integer', minimum: 0 },
                  },
                  required: ['key', 'text'],
                },
              },
            },
            required: ['fields'],
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: { accepted: { type: 'boolean' } },
              required: ['accepted'],
            },
            render(args, value) {
              return [{ type: 'text', text: JSON.stringify(value) }];
            },
          },
          async execute(args) {
            captured.push(args);
            return { accepted: true };
          },
        });
      },
    });

    try {
      handle.agent.followup({
        id: randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [
          {
            type: 'text',
            text: `${request.prompt}\n\n`
              + `When finished, call the ${SUPPORT_EMIT_TOOL} tool exactly once with `
              + '{"fields": {...}, "tasks": [{"key": "...", "text": "...", "ttlTurns": N}]}. '
              + 'Do not answer in prose.',
          },
        ],
      });

      const timeoutMs = Number.isInteger(cfg.dispatchTimeoutMs) && cfg.dispatchTimeoutMs > 0
        ? cfg.dispatchTimeoutMs
        : 120_000;
      let timedOut = false;
      await Promise.race([
        Promise.resolve(handle.agent.whenIdle()).catch(() => {}),
        delay(timeoutMs).then(() => {
          timedOut = true;
        }),
      ]);
      if (captured.length === 0) {
        // One settle round for a tool result committed just after idle.
        await delay(25);
      }
      if (captured.length === 0) {
        throw new Error(
          `support agent "${request.agentId}" produced no structured output`
            + (timedOut ? ` within ${timeoutMs}ms` : ''),
        );
      }
      return captured[captured.length - 1];
    } finally {
      try {
        await handle.dispose();
      } catch {
        /* teardown must not mask the dispatch result */
      }
    }
  };
}

/* ------------------------------------------------------------------ *
 * DSH 插件层
 * ------------------------------------------------------------------ */

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const cfg = isPlainObject(config) ? config : {};

  // Idempotent apply: the profile may already have applied this plugin (the
  // native self-test often calls apply again on the live ctx). Re-registering
  // the service or the prompt context would throw, so reuse the live service.
  if (ctx.reflect && typeof ctx.reflect.get === 'function') {
    const existing = ctx.reflect.get(`${PREFIX}Service`);
    if (existing && typeof existing.plan === 'function') {
      return existing;
    }
  }

  const agents = (Array.isArray(cfg.agents) ? cfg.agents : DEFAULT_AGENTS).map(normalizeAgentSpec);
  const maxTasks = Number.isInteger(cfg.maxTasks) && cfg.maxTasks >= 0 ? cfg.maxTasks : 16;

  const sessions = new Map();

  function getSession(sessionId) {
    const key = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'default';
    let s = sessions.get(key);
    if (!s) {
      s = {
        id: key,
        turn: 0,
        history: [],
        state: {},
        tasks: [],
        lastPlan: null,
        readyOutputs: {},
        inFlight: new Set(),
        dispatchErrors: [],
      };
      sessions.set(key, s);
    }
    return s;
  }

  /**
   * Resolve the live orchestration record for one prompt assembly.
   * `ctx.systemPrompt.assemble({ agent })` passes the owning Agent; the
   * diagnostic assembly (`assemble({})`) passes neither, so no session text is
   * injected there.
   */
  function sessionForAssembly(assemblyContext) {
    if (!isPlainObject(assemblyContext)) return undefined;
    const agent = assemblyContext.agent;
    if (agent && typeof agent.id === 'string' && sessions.has(agent.id)) {
      return sessions.get(agent.id);
    }
    const scope = assemblyContext.scope;
    if (scope && typeof scope.id === 'string' && sessions.has(scope.id)) {
      return sessions.get(scope.id);
    }
    if (typeof scope === 'string' && sessions.has(scope)) {
      return sessions.get(scope);
    }
    return undefined;
  }

  const service = {
    /**
     * 记录一轮用户输入并生成编排计划。
     * 返回 planTurn 的结果，同时把计划写回会话。
     * 已到达的异步支持 agent 输出（由 dispatchTurn 收集）会在此回合合并。
     */
    plan(sessionId, userUtterance, outputs, options) {
      const s = getSession(sessionId);
      const opts = isPlainObject(options) ? options : {};
      const history = s.history.slice();
      if (typeof userUtterance === 'string' && userUtterance.length > 0) {
        history.push({ user: userUtterance, response: '' });
      }
      const supplied = isPlainObject(outputs) ? outputs : {};
      const preempted = opts.preempted === true;
      const effective = preempted ? supplied : { ...s.readyOutputs, ...supplied };
      const plan = planTurn({
        turn: s.turn,
        history,
        state: s.state,
        agents,
        pendingTasks: s.tasks,
        outputs: effective,
        preempted,
      });
      if (!plan.preempted) {
        s.state = plan.nextState;
        s.tasks = plan.tasks.slice(0, maxTasks);
        s.history = history;
        s.turn += 1;
        s.readyOutputs = {};
      }
      s.lastPlan = plan;
      return plan;
    },

    /**
     * 真实执行一轮星座编排（对应 Algorithm 1 的派发部分）：
     *  1. 用 (history, state) 为每个支持 agent 构造提示；
     *  2. 同步支持 agent 等待结果，异步支持 agent 后台执行、结果进入下一回合；
     *  3. 结构化输出交给确定性的 UpdateState / ExtractTasks / GC，
     *     再由 (history, state, tasks) 生成主 agent 提示。
     *
     * options.dispatch 可注入自定义 dispatcher（测试或宿主自有运行时）；
     * 未提供时使用 DSH `ctx.agents.create` 创建真实支持 Agent。
     */
    async dispatchTurn(sessionId, userUtterance, options = {}) {
      const s = getSession(sessionId);
      const opts = isPlainObject(options) ? options : {};
      if (opts.preempted === true) {
        return service.plan(sessionId, userUtterance, {}, { preempted: true });
      }
      const dispatcher = resolveDispatcher(ctx, cfg, opts.dispatch);
      if (typeof dispatcher !== 'function') {
        throw new Error(
          'polarisOrchestrator: no support-agent dispatcher is available; '
          + 'pass options.dispatch or install a DSH agents registry',
        );
      }

      const history = s.history.slice();
      if (typeof userUtterance === 'string' && userUtterance.length > 0) {
        history.push({ user: userUtterance, response: '' });
      }
      const preview = planTurn({
        turn: s.turn,
        history,
        state: s.state,
        agents,
        pendingTasks: s.tasks,
        outputs: {},
        preempted: false,
      });

      const recordError = (agentId, mode, error) => {
        s.dispatchErrors.push({
          agentId,
          mode,
          message: error instanceof Error ? error.message : String(error),
        });
        if (s.dispatchErrors.length > 32) s.dispatchErrors.shift();
      };

      const runOne = async (agentId, mode) => {
        try {
          const value = await dispatcher({
            agentId,
            mode,
            prompt: preview.supportPrompts[agentId],
            sessionId: s.id,
            turn: s.turn,
            history,
            state: { ...s.state },
            tasks: s.tasks.slice(),
            signal: opts.signal,
          });
          return { agentId, value };
        } catch (error) {
          recordError(agentId, mode, error);
          return { agentId, value: undefined };
        }
      };

      const outputs = {};
      const syncResults = await Promise.all(preview.syncAgents.map((id) => runOne(id, 'sync')));
      for (const result of syncResults) {
        if (isPlainObject(result.value)) outputs[result.agentId] = result.value;
      }

      // Async support agents run in the background: their observations are
      // merged by a LATER turn, never by the turn that launched them.
      const late = {};
      let turnCommitted = false;
      for (const id of preview.asyncAgents) {
        const job = runOne(id, 'async').then((result) => {
          if (!isPlainObject(result.value)) return;
          if (turnCommitted) {
            s.readyOutputs[id] = result.value;
          } else {
            late[id] = result.value;
          }
        });
        s.inFlight.add(job);
        job.finally(() => {
          s.inFlight.delete(job);
        });
      }

      const plan = service.plan(sessionId, userUtterance, outputs);
      turnCommitted = true;
      for (const [id, value] of Object.entries(late)) {
        s.readyOutputs[id] = value;
      }
      return plan;
    },

    /** Wait until all background async support-agent dispatches settle. */
    async whenIdle(sessionId) {
      const s = getSession(sessionId);
      while (s.inFlight.size > 0) {
        await Promise.allSettled([...s.inFlight]);
      }
    },

    /** 记录主 agent 回复，闭合当前回合。 */
    recordResponse(sessionId, response) {
      const s = getSession(sessionId);
      assertString(response, 'response');
      if (s.history.length === 0) {
        s.history.push({ user: '', response });
      } else {
        const last = s.history[s.history.length - 1];
        s.history[s.history.length - 1] = { user: last.user, response };
      }
      return s.history.length;
    },

    /** 新语音活动：作废本轮星座计算。 */
    preempt(sessionId) {
      const s = getSession(sessionId);
      s.lastPlan = { turn: s.turn, preempted: true };
      return s.lastPlan;
    },

    snapshot(sessionId) {
      const s = getSession(sessionId);
      return {
        turn: s.turn,
        history: s.history.slice(),
        state: { ...s.state },
        tasks: s.tasks.slice(),
        dispatchErrors: s.dispatchErrors.slice(),
        inFlight: s.inFlight.size,
      };
    },

    reset(sessionId) {
      const key = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'default';
      sessions.delete(key);
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}:constellation`,
      order: 40,
      required: true,
      interpolate: false,
      text: (assemblyContext) => {
        const lines = [
          'Constellation orchestration is active.',
          'Support agents run before the primary reply; their structured fields update shared state',
          'and their short-horizon tasks are injected into the primary prompt until they expire.',
        ];
        if (agents.length > 0) {
          lines.push('Registered support agents:');
          for (const a of agents) {
            lines.push(`- ${a.id} (${a.mode}, ttl=${a.ttlTurns})`);
          }
        } else {
          lines.push('No support agents are registered for this profile.');
        }
        const live = sessionForAssembly(assemblyContext);
        if (live && (live.history.length > 0 || Object.keys(live.state).length > 0 || live.tasks.length > 0)) {
          lines.push('');
          lines.push(`Live orchestration state for session ${live.id}:`);
          lines.push(buildPrimaryPrompt(live.history, live.state, live.tasks));
        }
        return lines.join('\n');
      },
    });
  }

  return service;
}

export default { name, inject, apply };