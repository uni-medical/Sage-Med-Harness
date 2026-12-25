// LOCKED: false
export const name = 'context-memory-compaction';
export const inject = ['systemPrompt', 'tools'];
export const TOOL_NAME = 'contextMemoryCompactionRecord';
export const DEFAULT_MAX_CONTEXT_CHARS = 1024;
export const DEFAULT_MAX_EVENT_CHARS = 512;

const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);

function readSessionId(value) {
  if (typeof value === 'string' && value.length > 0) return value;
  if (!value || typeof value !== 'object') return null;
  if (typeof value.id === 'string' && value.id.length > 0) return value.id;
  if (typeof value.sessionId === 'string' && value.sessionId.length > 0) return value.sessionId;
  if (value.session && value.session !== value) return readSessionId(value.session);
  return null;
}

function cloneUnits(state) {
  if (!state || !Array.isArray(state.units)) return [];
  return state.units
    .filter((u) => u && typeof u.text === 'string' && u.text.length > 0)
    .map((u) => ({ type: u.type, text: u.text, inject: u.inject === true }));
}

function unitsToText(units) {
  return units.map((u) => u.text).join(NL);
}

export function normalizeConfig(config = {}) {
  const c = config && typeof config === 'object' ? config : {};
  const ct = Number(c.contextThreshold);
  const et = Number(c.eventOutputThreshold);
  return {
    contextThreshold: Number.isFinite(ct) && ct > 0 ? Math.floor(ct) : DEFAULT_MAX_CONTEXT_CHARS,
    eventOutputThreshold: Number.isFinite(et) && et > 0 ? Math.floor(et) : DEFAULT_MAX_EVENT_CHARS
  };
}

export function createState() {
  return { units: [] };
}

export function summarizeText(text, maxChars) {
  const source = String(text ?? '').split(CR).join('').trim();
  const limit = Math.max(1, Math.floor(Number(maxChars)) || 1);
  if (source.length <= limit) return source;
  const lines = source.split(NL).map((x) => x.trim()).filter((x) => x.length > 0);
  const mark = /(result|finding|key|summary|decision|task|output|conclusion|error|结论|结果|关键)/i;
  const priority = lines.filter((l) => mark.test(l));
  const ordered = [];
  for (const line of [...priority, lines[0], lines[lines.length - 1]]) {
    if (line && !ordered.includes(line)) ordered.push(line);
  }
  const parts = [];
  let used = 0;
  for (const line of ordered) {
    const sep = parts.length ? 1 : 0;
    const room = limit - used - sep;
    if (room <= 0) break;
    const chunk = line.length <= room ? line : line.slice(0, room);
    parts.push(chunk);
    used += sep + chunk.length;
  }
  let result = parts.join(NL);
  if (!result) result = source.slice(0, limit);
  if (result.length >= source.length) result = result.slice(0, Math.max(1, source.length - 1));
  return result;
}

export function promptFragmentForState(state) {
  const units = Array.isArray(state?.units) ? state.units : [];
  const texts = units
    .filter((u) => u && u.inject === true && typeof u.text === 'string' && u.text.length > 0)
    .map((u) => u.text);
  if (!texts.length) return '';
  return '上下文记忆压缩摘要:' + NL + texts.join(NL);
}

export function recordContextWindow(state = createState(), input = {}, config = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('input must be an object');
  }
  if (input.reset !== undefined && typeof input.reset !== 'boolean') {
    throw new TypeError('reset must be a boolean');
  }
  const context = input.context === undefined ? '' : input.context;
  const eventOutput = input.eventOutput === undefined ? '' : input.eventOutput;
  if (typeof context !== 'string') throw new TypeError('context must be a string');
  if (typeof eventOutput !== 'string') throw new TypeError('eventOutput must be a string');

  const settings = normalizeConfig(config);
  const units = input.reset === true ? [] : cloneUnits(state);
  const rawUnits = units.map((u) => ({ ...u }));
  let eventOutputCompressed = false;

  if (context.length > 0) {
    units.push({ type: 'context-raw', text: context, inject: false });
  }
  if (eventOutput.length > 0) {
    if (eventOutput.length > settings.eventOutputThreshold) {
      const cap = Math.min(eventOutput.length - 1, Math.max(16, Math.floor(settings.eventOutputThreshold / 2)));
      const summary = summarizeText(eventOutput, cap);
      units.push({ type: 'event-output-summary', text: summary, inject: true });
      eventOutputCompressed = true;
    } else {
      units.push({ type: 'event-output', text: eventOutput, inject: false });
    }
  }

  if (context.length > 0) {
    rawUnits.push({ type: 'context-raw', text: context, inject: false });
  }
  if (eventOutput.length > 0) {
    rawUnits.push({ type: 'event-output', text: eventOutput, inject: false });
  }
  const windowLengthBefore = unitsToText(rawUnits).length;
  const combined = unitsToText(units);
  const before = combined.length;
  let nextUnits = units;
  let after = before;
  let contextCompressed = false;

  if (before > settings.contextThreshold) {
    const cap = Math.min(before - 1, Math.max(16, Math.floor(settings.contextThreshold / 2)));
    const summary = summarizeText(combined, cap);
    nextUnits = [{ type: 'context-window-summary', text: summary, inject: true }];
    after = summary.length;
    contextCompressed = true;
  }

  const nextState = { units: nextUnits };
  return {
    state: nextState,
    result: {
      contextCompressed,
      eventOutputCompressed,
      windowLengthBefore,
      windowLengthAfter: after,
      promptFragment: promptFragmentForState(nextState)
    }
  };
}

export function apply(ctx, config = {}) {
  const settings = normalizeConfig(config);
  const states = new Map();

  const keyFromExec = (exec) =>
    readSessionId(exec?.agent?.session) ??
    readSessionId(exec?.agent) ??
    readSessionId(exec?.session) ??
    '__default__';

  const keyFromAssemble = (assembleCtx) =>
    readSessionId(assembleCtx?.session) ??
    readSessionId(assembleCtx?.agent?.session) ??
    readSessionId(assembleCtx?.sessionId) ??
    '__default__';

  ctx.tools.register({
    name: TOOL_NAME,
    description: '记录运行时上下文或事件输出，执行阈值压缩，并返回是否触发压缩及当前提示摘要。',
    parameters: {
      type: 'object',
      properties: {
        context: { type: 'string', description: '当前待监控的上下文文本。' },
        eventOutput: { type: 'string', description: '单个事件或工具输出的原始文本。' },
        reset: { type: 'boolean', description: '可选，先清空当前会话窗口再处理本次输入。' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionId = keyFromExec(exec);
      const current = states.get(sessionId) ?? createState();
      const { state: next, result } = recordContextWindow(current, args ?? {}, settings);
      states.set(sessionId, next);
      return { sessionId, ...result };
    }
  });

  ctx.systemPrompt.section({
    name: 'context-memory-compaction-window',
    order: 900,
    text: (assembleCtx) => {
      const sessionId = keyFromAssemble(assembleCtx);
      return promptFragmentForState(states.get(sessionId));
    }
  });
}