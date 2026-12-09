// LOCKED: false
// LOCKED: false
/**
 * MedLog 事件链接层（arXiv:2510.04033v2《A global log for medical AI》）。
 *
 * 机制：每次真实模型调用开始时写入首条消息（Header、Model instance、User identity、Target
 * identity、Inputs），并生成稳定的 event_id；同一次运行中的多阶段/agentic 调用用 run_id 与
 * parent_event_id 关联；后续片段按 event_id 追加 artifacts / outputs / outcomes / feedback。
 *
 * 拦截点是宿主真实的 `llm/stream` waterfall（等价于论文所述 API 网关 / LLM 代理 / sidecar
 * 位置）：只观察请求与分块流，包装 next() 后原样转发，不替换原生 agent-loop，也不决定任务
 * 拆解、工具选择或停止条件。写入通过 write-only 收集器异步进行：start() 同步返回，内存记录
 * 立即可读，不阻塞推理与下游动作。
 */
import { randomUUID } from 'node:crypto';

export const name = 'medlog-event-link';
export const inject = [];

const PROTOCOL_VERSION = '0.0.1';
const SERVICE_NAME = 'medlogEventLink';
const STREAM_EVENT = 'llm/stream';
const CORE_FIELDS = [
  'header',
  'model',
  'user',
  'target',
  'inputs',
  'artifacts',
  'outputs',
  'outcomes',
  'feedback',
];
const APPENDABLE_FIELDS = ['artifacts', 'outputs', 'outcomes', 'feedback'];
const MAX_PROJECTION_DEPTH = 8;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function requireNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function requirePlainObject(v, label) {
  if (!isPlainObject(v)) {
    throw new TypeError(`${label} must be a plain object`);
  }
  return v;
}

/**
 * 校验并规范化一次模型调用的起始消息。
 * 返回 { eventId, runId, parentEventId, record }。
 */
export function buildStartMessage(input, options = {}) {
  requirePlainObject(input, 'start message');
  const { model, user, target, inputs } = input;
  requirePlainObject(model, 'model');
  requireNonEmptyString(model.id, 'model.id');
  requirePlainObject(user, 'user');
  requireNonEmptyString(user.id, 'user.id');
  requirePlainObject(inputs, 'inputs');
  if (target !== undefined && target !== null) {
    requirePlainObject(target, 'target');
    requireNonEmptyString(target.id, 'target.id');
  }
  const headerIn = input.header === undefined
    ? {}
    : requirePlainObject(input.header, 'header');

  const eventId = options.eventId !== undefined
    ? requireNonEmptyString(options.eventId, 'eventId')
    : randomUUID();
  const runId = options.runId !== undefined && options.runId !== null
    ? requireNonEmptyString(options.runId, 'runId')
    : null;
  const parentEventId = options.parentEventId !== undefined && options.parentEventId !== null
    ? requireNonEmptyString(options.parentEventId, 'parentEventId')
    : null;

  const header = {
    medlogVersion: PROTOCOL_VERSION,
    eventId,
    timestamp: headerIn.timestamp !== undefined
      ? requireNonEmptyString(headerIn.timestamp, 'header.timestamp')
      : new Date().toISOString(),
    ...(runId ? { runId } : {}),
    ...(parentEventId ? { parentEventId } : {}),
    ...(headerIn.systemInfo !== undefined ? { systemInfo: headerIn.systemInfo } : {}),
  };

  const record = {
    header,
    model: { ...model },
    user: { ...user },
    ...(target ? { target: { ...target } } : {}),
    inputs: { ...inputs },
  };

  return { eventId, runId, parentEventId, record };
}

/**
 * 校验并规范化一条追加片段消息。
 * 返回 { eventId, field, payload }。
 */
export function buildAppendMessage(input) {
  requirePlainObject(input, 'append message');
  const eventId = requireNonEmptyString(input.eventId, 'eventId');
  const field = requireNonEmptyString(input.field, 'field');
  if (!APPENDABLE_FIELDS.includes(field)) {
    throw new RangeError(
      `field must be one of ${APPENDABLE_FIELDS.join(', ')}, got ${field}`,
    );
  }
  const payload = requirePlainObject(input.payload, 'payload');
  return { eventId, field, payload: { ...payload } };
}

/**
 * 将起始消息与追加片段合并为一条完整记录。
 * fragments: [{ field, payload }]，按到达顺序合并；同一字段多次追加时后者覆盖前者。
 */
export function assembleRecord(startRecord, fragments = []) {
  requirePlainObject(startRecord, 'startRecord');
  if (!Array.isArray(fragments)) {
    throw new TypeError('fragments must be an array');
  }
  const record = { ...startRecord };
  for (const frag of fragments) {
    requirePlainObject(frag, 'fragment');
    const field = requireNonEmptyString(frag.field, 'fragment.field');
    if (!APPENDABLE_FIELDS.includes(field)) {
      throw new RangeError(`fragment.field must be one of ${APPENDABLE_FIELDS.join(', ')}`);
    }
    record[field] = { ...(record[field] || {}), ...requirePlainObject(frag.payload, 'fragment.payload') };
  }
  return record;
}

/**
 * 检查记录是否包含全部核心字段（缺失字段以数组返回）。
 */
export function missingCoreFields(record) {
  requirePlainObject(record, 'record');
  return CORE_FIELDS.filter((f) => record[f] === undefined || record[f] === null);
}

/**
 * 按 run_id 对记录分组，返回 Map<runId, records[]>；无 runId 的记录归入 null 组。
 */
export function groupByRun(records) {
  if (!Array.isArray(records)) {
    throw new TypeError('records must be an array');
  }
  const groups = new Map();
  for (const rec of records) {
    requirePlainObject(rec, 'record');
    const header = requirePlainObject(rec.header, 'record.header');
    const runId = header.runId === undefined ? null : header.runId;
    if (!groups.has(runId)) groups.set(runId, []);
    groups.get(runId).push(rec);
  }
  return groups;
}

/**
 * 依据 parent_event_id 构建事件树，返回 Map<eventId, childEventIds[]>。
 */
export function buildEventTree(records) {
  if (!Array.isArray(records)) {
    throw new TypeError('records must be an array');
  }
  const children = new Map();
  for (const rec of records) {
    requirePlainObject(rec, 'record');
    const header = requirePlainObject(rec.header, 'record.header');
    const eventId = requireNonEmptyString(header.eventId, 'record.header.eventId');
    if (!children.has(eventId)) children.set(eventId, []);
    if (header.parentEventId) {
      const parent = requireNonEmptyString(header.parentEventId, 'record.header.parentEventId');
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(eventId);
    }
  }
  return children;
}

/**
 * 创建 write-only 收集器：异步写入，不阻塞调用方；失败进入重试队列。
 * 只保留仍在投递中的 Promise，长时间运行时不会因已完成的写入而无界增长。
 */
export function createCollector(sink, options = {}) {
  if (typeof sink !== 'function') {
    throw new TypeError('sink must be a function');
  }
  const maxRetries = Number.isInteger(options.maxRetries) ? options.maxRetries : 2;
  const pending = new Set();
  const failed = [];
  let closed = false;

  async function flushOne(message) {
    let attempt = 0;
    for (;;) {
      try {
        await sink(message);
        return true;
      } catch (err) {
        attempt += 1;
        if (attempt > maxRetries) {
          failed.push({ message, error: err });
          return false;
        }
      }
    }
  }

  return {
    write(message) {
      if (closed) throw new Error('collector is closed');
      requirePlainObject(message, 'message');
      const p = flushOne(message);
      pending.add(p);
      const settle = () => { pending.delete(p); };
      p.then(settle, settle);
      return p;
    },
    async drain() {
      const batch = [...pending];
      pending.clear();
      return Promise.all(batch);
    },
    failed() {
      return failed.slice();
    },
    close() {
      closed = true;
    },
  };
}

/**
 * 创建事件链接服务：管理 event_id / run_id / parent_event_id 的生成与片段追加。
 * start() 同步返回并立即写入内存索引，读回不等待 sink；sink 只承担异步外送。
 */
export function createLinkService(collector) {
  if (!collector || typeof collector.write !== 'function') {
    throw new TypeError('collector with write() is required');
  }
  const records = new Map();

  return {
    start(input, options = {}) {
      const { eventId, runId, parentEventId, record } = buildStartMessage(input, options);
      records.set(eventId, { record, fragments: [] });
      collector.write({ kind: 'start', eventId, runId, parentEventId, record });
      return { eventId, runId, parentEventId };
    },
    append(input) {
      const { eventId, field, payload } = buildAppendMessage(input);
      const entry = records.get(eventId);
      if (!entry) {
        throw new Error(`unknown eventId: ${eventId}`);
      }
      entry.fragments.push({ field, payload });
      collector.write({ kind: 'append', eventId, field, payload });
      return { eventId, field };
    },
    get(eventId) {
      const entry = records.get(requireNonEmptyString(eventId, 'eventId'));
      if (!entry) return null;
      return assembleRecord(entry.record, entry.fragments);
    },
    list() {
      return [...records.keys()];
    },
  };
}

/**
 * 把一个请求载荷投影成可 JSON 序列化的普通对象，保留 role/文本/工具调用与工具结果，
 * 丢弃函数、symbol、原型方法等不可记录内容，避免把宿主的活对象带进日志。
 */
export function projectValue(value, depth = 0) {
  if (value === null) return null;
  const kind = typeof value;
  if (kind === 'string' || kind === 'number' || kind === 'boolean') return value;
  if (kind === 'bigint') return value.toString();
  if (kind !== 'object') return undefined;
  if (depth >= MAX_PROJECTION_DEPTH) return '[max-depth]';
  if (Array.isArray(value)) {
    return value.map((item) => projectValue(item, depth + 1) ?? null);
  }
  const projected = {};
  let keys;
  try {
    keys = Object.keys(value);
  } catch {
    return '[unreadable]';
  }
  for (const key of keys) {
    let item;
    try {
      item = value[key];
    } catch {
      projected[key] = '[unreadable]';
      continue;
    }
    const itemKind = typeof item;
    if (itemKind === 'function' || itemKind === 'symbol' || itemKind === 'undefined') continue;
    const converted = projectValue(item, depth + 1);
    if (converted !== undefined) projected[key] = converted;
  }
  return projected;
}

/**
 * 把真实 GenerateOptions 投影成 MedLog inputs：消息内容（含工具结果）、模型路由与工具清单。
 * 只读，不修改宿主请求；深度受限，避免把巨大附件或循环结构写入日志。
 */
export function projectRequestInputs(options) {
  const messages = Array.isArray(options.messages)
    ? options.messages.map((message) => {
      if (!isPlainObject(message)) return projectValue(message) ?? null;
      const projected = {
        role: typeof message.role === 'string' ? message.role : 'unknown',
        content: projectValue(message.content) ?? null,
      };
      if (message.toolCallId !== undefined) projected.toolCallId = String(message.toolCallId);
      if (message.isError !== undefined) projected.isError = Boolean(message.isError);
      return projected;
    })
    : [];
  const inputs = {
    messages,
    provider: typeof options.provider === 'string' ? options.provider : undefined,
    model: typeof options.model === 'string' ? options.model : undefined,
  };
  if (options.sessionId !== undefined && options.sessionId !== null) {
    inputs.sessionId = String(options.sessionId);
  }
  if (Array.isArray(options.tools)) {
    inputs.toolNames = options.tools
      .filter((tool) => isPlainObject(tool) && typeof tool.name === 'string')
      .map((tool) => tool.name);
  }
  return inputs;
}

function indexKey(index) {
  return Number.isInteger(index) && index >= 0 ? index : 0;
}

function orderedText(store) {
  return [...store.keys()]
    .sort((a, b) => a - b)
    .map((key) => store.get(key))
    .join('');
}

/**
 * 累积一条模型响应流：文本、推理文本、工具调用、usage 与终止原因。
 * 容忍只有 delta 的适配器；block-end 携带的完整块优先于增量文本。
 */
export function createStreamObserver() {
  const text = new Map();
  const reasoning = new Map();
  const toolCalls = new Map();
  let usage = null;
  let finish = null;
  let sawToolCall = false;

  return {
    push(chunk) {
      if (!isPlainObject(chunk)) return;
      switch (chunk.type) {
        case 'text-delta': {
          const key = indexKey(chunk.index);
          text.set(key, (text.get(key) ?? '') + String(chunk.text ?? ''));
          return;
        }
        case 'reasoning-delta': {
          const key = indexKey(chunk.index);
          reasoning.set(key, (reasoning.get(key) ?? '') + String(chunk.text ?? ''));
          return;
        }
        case 'tool-call-delta': {
          const key = indexKey(chunk.index);
          const current = toolCalls.get(key) ?? { id: undefined, name: undefined, arguments: '' };
          sawToolCall = true;
          if (chunk.id !== undefined && chunk.id !== null) current.id = String(chunk.id);
          if (typeof chunk.name === 'string' && chunk.name) current.name = chunk.name;
          current.arguments += String(chunk.argumentsDelta ?? '');
          toolCalls.set(key, current);
          return;
        }
        case 'block-end': {
          const block = chunk.block;
          if (!isPlainObject(block)) return;
          const key = indexKey(chunk.index);
          if (block.type === 'text') {
            text.set(key, String(block.text ?? ''));
          } else if (block.type === 'reasoning') {
            reasoning.set(key, String(block.text ?? ''));
          } else if (block.type === 'tool-call') {
            sawToolCall = true;
            toolCalls.set(key, {
              id: block.id === undefined || block.id === null ? undefined : String(block.id),
              name: typeof block.name === 'string' ? block.name : undefined,
              arguments: typeof block.arguments === 'string'
                ? block.arguments
                : JSON.stringify(block.arguments ?? ''),
            });
          }
          return;
        }
        case 'usage': {
          usage = projectValue(chunk.usage) ?? null;
          return;
        }
        case 'finish': {
          finish = isPlainObject(chunk.reason) ? projectValue(chunk.reason) : null;
          return;
        }
        default:
          return;
      }
    },
    result() {
      const textOut = orderedText(text);
      const reasoningOut = orderedText(reasoning);
      return {
        text: textOut,
        reasoning: reasoningOut,
        toolCalls: [...toolCalls.keys()]
          .sort((a, b) => a - b)
          .map((key) => {
            const call = toolCalls.get(key);
            return {
              id: call.id,
              name: call.name,
              arguments: call.arguments,
            };
          }),
        usage,
        finish,
        hasToolCalls: sawToolCall || (finish !== null && finish.kind === 'tool-calls'),
      };
    },
  };
}

function sessionKey(options) {
  const sessionId = options.sessionId;
  if (typeof sessionId === 'string' && sessionId.trim() !== '') return `session:${sessionId}`;
  if (sessionId !== undefined && sessionId !== null && String(sessionId).trim() !== '') {
    return `session:${String(sessionId)}`;
  }
  return 'anonymous';
}

/**
 * 维护“同一次 Agent 回合”的关联状态：一次回合的第一个模型调用开启 run_id；该次调用产生
 * 工具调用时，后续继续调用的模型请求以同一 run_id 且 parent_event_id 指向它，形成可解析的
 * 父子链；回合结束（无工具调用、失败或中止）则关闭该 run。
 */
export function createInvocationTracker() {
  const openRuns = new Map();
  return {
    begin(options) {
      const key = sessionKey(options);
      const parent = openRuns.get(key);
      return {
        key,
        runId: parent ? parent.runId : `run-${randomUUID()}`,
        parentEventId: parent ? parent.eventId : null,
      };
    },
    settle(key, eventId, runId, continuesRun) {
      if (continuesRun) {
        openRuns.set(key, { eventId, runId });
        return;
      }
      const current = openRuns.get(key);
      if (current && current.eventId === eventId) openRuns.delete(key);
    },
    clear() {
      openRuns.clear();
    },
    size() {
      return openRuns.size;
    },
  };
}

function describeError(error) {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(typeof error.code === 'string' ? { code: error.code } : {}),
    };
  }
  return { name: 'Error', message: String(error) };
}

function normalizeTargetSpec(spec) {
  if (spec === undefined || spec === null) return null;
  if (typeof spec === 'string') {
    return spec.trim() === '' ? null : { id: spec };
  }
  if (isPlainObject(spec) && typeof spec.id === 'string' && spec.id.trim() !== '') {
    return { ...spec };
  }
  return null;
}

function resolveTarget(config, options) {
  const spec = config.target;
  if (typeof spec === 'function') {
    try {
      return normalizeTargetSpec(spec({ options }));
    } catch {
      return null;
    }
  }
  return normalizeTargetSpec(spec);
}

/**
 * 决定一个真实模型请求是否进入 MedLog 事件链。
 * 默认排除宿主显式声明 purpose 的辅助调用（如 session-title、compaction、auto-review）：
 * 它们不属于 Agent 回合的推理链，混入会破坏 run_id/parent 链的语义。
 */
function shouldRecord(options, config) {
  if (!isPlainObject(options)) return false;
  if (!Array.isArray(options.messages) || options.messages.length === 0) return false;
  if (typeof config.filter === 'function') {
    let allowed;
    try {
      allowed = config.filter(options);
    } catch {
      return false;
    }
    if (!allowed) return false;
  }
  if (config.includeAuxiliary !== true && options.purpose !== undefined && options.purpose !== null) {
    return false;
  }
  return true;
}

function buildStartInput(options, config) {
  const inputs = projectRequestInputs(options);
  const user = {
    id: options.toolHistory !== undefined ? 'dsh-agent-loop' : 'dsh-llm-caller',
  };
  if (options.sessionId !== undefined && options.sessionId !== null) {
    user.sessionId = String(options.sessionId);
  }
  const model = { id: options.model };
  if (typeof options.provider === 'string' && options.provider) model.provider = options.provider;
  if (options.reasoningEffort !== undefined && options.reasoningEffort !== null) {
    model.reasoningEffort = String(options.reasoningEffort);
  }
  const target = resolveTarget(config, options);
  return {
    model,
    user,
    ...(target ? { target } : {}),
    inputs,
  };
}

function classifyOutcome(observation, completed, failure) {
  if (failure) return 'failed';
  if (!completed) return 'aborted';
  const kind = observation.finish && observation.finish.kind;
  if (kind === 'error') return 'failed';
  if (kind === 'aborted') return 'aborted';
  return 'completed';
}

/**
 * 创建 `llm/stream` 监听器：包装 next() 返回的分块流，原样转发每一块，同时在流结束时按
 * event_id 追加 artifacts / outputs / outcomes 片段。记录失败绝不改变推理结果。
 */
export function createStreamInterceptor(service, tracker, config = {}) {
  if (!service || typeof service.start !== 'function' || typeof service.append !== 'function') {
    throw new TypeError('link service with start()/append() is required');
  }
  if (!tracker || typeof tracker.begin !== 'function' || typeof tracker.settle !== 'function') {
    throw new TypeError('invocation tracker is required');
  }
  const cfg = isPlainObject(config) ? config : {};

  function finishRecord(handle, observation, completed, failure) {
    const { eventId, runId, key, startedAt } = handle;
    const status = classifyOutcome(observation, completed, failure);
    const outputs = { text: observation.text };
    service.append({ eventId, field: 'outputs', payload: outputs });
    if (observation.toolCalls.length > 0 || observation.reasoning) {
      service.append({
        eventId,
        field: 'artifacts',
        payload: {
          ...(observation.reasoning ? { reasoning: observation.reasoning } : {}),
          ...(observation.toolCalls.length > 0 ? { toolCalls: observation.toolCalls } : {}),
        },
      });
    }
    const durationMs = Date.now() - startedAt;
    service.append({
      eventId,
      field: 'outcomes',
      payload: {
        status,
        durationMs,
        toolCallCount: observation.toolCalls.length,
        ...(observation.finish ? { finishReason: observation.finish } : {}),
        ...(observation.usage ? { usage: observation.usage } : {}),
        ...(failure ? { error: describeError(failure) } : {}),
      },
    });
    tracker.settle(key, eventId, runId, status === 'completed' && observation.hasToolCalls === true);
  }

  return function intercept(options, next) {
    if (typeof next !== 'function') {
      return next;
    }
    let handle = null;
    if (shouldRecord(options, cfg)) {
      try {
        const chain = tracker.begin(options);
        const observation = createStreamObserver();
        const started = service.start(buildStartInput(options, cfg), {
          runId: chain.runId,
          parentEventId: chain.parentEventId,
        });
        handle = {
          ...chain,
          eventId: started.eventId,
          observation,
          startedAt: Date.now(),
        };
      } catch {
        handle = null;
      }
    }

    let stream;
    try {
      stream = next();
    } catch (error) {
      if (handle) {
        try {
          finishRecord(handle, handle.observation.result(), false, error);
        } catch {
          // 记录失败不得改变原有异常
        }
      }
      throw error;
    }

    return observeStream(stream, handle, finishRecord);
  };
}

async function* observeStream(stream, handle, finishRecord) {
  if (!handle) {
    yield* stream;
    return;
  }
  let completed = false;
  let failure = null;
  try {
    for await (const chunk of stream) {
      try {
        handle.observation.push(chunk);
      } catch {
        // 观察失败不得影响被转发的分块
      }
      yield chunk;
    }
    completed = true;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      finishRecord(handle, handle.observation.result(), completed, failure);
    } catch {
      // 记录失败不得影响推理结果或原始异常
    }
  }
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const cfg = isPlainObject(config) ? config : {};
  const sink = typeof cfg.sink === 'function'
    ? cfg.sink
    : async () => {};
  const collector = createCollector(sink, { maxRetries: cfg.maxRetries });
  const service = createLinkService(collector);
  const tracker = createInvocationTracker();
  const intercept = createStreamInterceptor(service, tracker, cfg);

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, service);
  }
  // 真实宿主的模型调用入口：包装 waterfall 的 next()，不替换 agent-loop 本身。
  if (typeof ctx.on === 'function') {
    ctx.on(STREAM_EVENT, intercept);
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      tracker.clear();
      collector.close();
    });
  }
  return service;
}