// LOCKED: false
// LOCKED: false
// PathAgent analytic-state external memory (contextMemory role).
//
// Paper: §3 models the analytic process as states S_t = (M_t, Loc, Des) plus
// the action/finding trace, and §3.5 / Algorithm 1 merge S_1..S_t for the
// final synthesis. This plugin keeps that state per real DSH session and
// renders it through the system prompt; it does not replace Agent/AgentFactory
// and never calls a model itself.

const NAME = 'pathagent-state-memory';
const PREFIX = 'pathagentStateMemory';

const DEFAULT_MAX_ENTRIES = 200;
const DEFAULT_MAX_CHARS = 12000;

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function normalizeMagnification(mag) {
  assertFiniteNumber(mag, 'magnification');
  if (mag <= 0) {
    throw new RangeError('magnification must be > 0');
  }
  return mag;
}

function normalizeLocation(loc) {
  if (!loc || typeof loc !== 'object') {
    throw new TypeError('location must be an object with x and y');
  }
  assertFiniteNumber(loc.x, 'location.x');
  assertFiniteNumber(loc.y, 'location.y');
  return { x: loc.x, y: loc.y };
}

function entryKey(entry) {
  return `${entry.magnification}|${entry.location.x}|${entry.location.y}`;
}

function makeEntry(magnification, location, description, round) {
  const mag = normalizeMagnification(magnification);
  const loc = normalizeLocation(location);
  assertNonEmptyString(description, 'description');
  const r = round === undefined ? 0 : round;
  if (!Number.isInteger(r) || r < 0) {
    throw new RangeError('round must be a non-negative integer');
  }
  return {
    magnification: mag,
    location: loc,
    description: description.trim(),
    round: r,
  };
}

// 集合并语义：同 (mag, x, y) 只保留一条；incoming 描述覆盖旧描述，round 取较小值。
function mergeEntries(existing, incoming) {
  if (!Array.isArray(existing)) throw new TypeError('existing must be an array');
  if (!Array.isArray(incoming)) throw new TypeError('incoming must be an array');
  const map = new Map();
  for (const raw of existing) {
    const e = makeEntry(raw.magnification, raw.location, raw.description, raw.round);
    map.set(entryKey(e), e);
  }
  for (const raw of incoming) {
    const e = makeEntry(raw.magnification, raw.location, raw.description, raw.round);
    const key = entryKey(e);
    const prev = map.get(key);
    if (prev) {
      map.set(key, {
        magnification: e.magnification,
        location: e.location,
        description: e.description,
        round: Math.min(prev.round, e.round),
      });
    } else {
      map.set(key, e);
    }
  }
  return Array.from(map.values()).sort(compareEntries);
}

function compareEntries(a, b) {
  if (a.round !== b.round) return a.round - b.round;
  if (a.magnification !== b.magnification) return a.magnification - b.magnification;
  if (a.location.x !== b.location.x) return a.location.x - b.location.x;
  return a.location.y - b.location.y;
}

function createState() {
  return { entries: [], actions: [], findings: [], round: 0 };
}

function cloneState(state) {
  if (!state || typeof state !== 'object') throw new TypeError('state must be an object');
  return {
    entries: Array.isArray(state.entries)
      ? state.entries.map((e) => ({
          magnification: e.magnification,
          location: { x: e.location.x, y: e.location.y },
          description: e.description,
          round: Number.isInteger(e.round) ? e.round : 0,
        }))
      : [],
    actions: Array.isArray(state.actions) ? state.actions.map((a) => ({ ...a })) : [],
    findings: Array.isArray(state.findings)
      ? state.findings.map((f) => ({
          round: f.round,
          keys: Array.isArray(f.keys) ? f.keys.slice() : [],
        }))
      : [],
    round: Number.isInteger(state.round) ? state.round : 0,
  };
}

// 追加一轮：动作 + 新发现（集合并入 entries）。返回新状态，不修改入参。
// 所有条目先规范化，非法输入在任何状态变更之前抛出。
function appendRound(state, action, newEntries) {
  const next = cloneState(state);
  assertNonEmptyString(action, 'action');
  if (!Array.isArray(newEntries)) throw new TypeError('entries must be an array');
  const round = next.round + 1;
  const normalized = newEntries.map((raw) =>
    makeEntry(raw.magnification, raw.location, raw.description, round)
  );
  next.entries = mergeEntries(next.entries, normalized);
  next.actions.push({ round, action: action.trim() });
  next.findings.push({ round, keys: normalized.map(entryKey) });
  next.round = round;
  return next;
}

// 合并 S1..St：条目做集合并，动作/发现按 (round, 内容) 去重。
// 关键：appendRound 的返回值已经包含此前轮次的轨迹，直接 concat 会把同一轮
// 动作/发现重复计数（旧实现 3 !== 2 的失败点）。
function mergeAllStates(states) {
  if (!Array.isArray(states)) throw new TypeError('states must be an array');
  const entries = [];
  const actions = new Map();
  const findings = new Map();
  let round = 0;
  for (const raw of states) {
    const state = cloneState(raw);
    entries.push(...state.entries);
    for (const action of state.actions) {
      const actionRound = Number.isInteger(action.round) ? action.round : 0;
      actions.set(`${actionRound}\u0000${action.action}`, { round: actionRound, action: action.action });
    }
    for (const finding of state.findings) {
      const findingRound = Number.isInteger(finding.round) ? finding.round : 0;
      const keys = Array.isArray(finding.keys) ? finding.keys.map(String) : [];
      findings.set(`${findingRound}\u0000${keys.join('|')}`, { round: findingRound, keys });
    }
    round = Math.max(round, state.round);
  }
  return {
    entries: mergeEntries([], entries),
    actions: Array.from(actions.values()).sort((a, b) => a.round - b.round),
    findings: Array.from(findings.values()).sort((a, b) => a.round - b.round),
    round,
  };
}

// 容量控制：先按条目数上限裁剪（淘汰最早轮次），再按字符上限裁剪。
// 动作/发现轨迹不参与裁剪：论文要求最终综合仍能引用完整轨迹索引。
function pruneState(state, options) {
  const opts = options || {};
  const maxEntries = Number.isInteger(opts.maxEntries) && opts.maxEntries > 0
    ? opts.maxEntries
    : DEFAULT_MAX_ENTRIES;
  const maxChars = Number.isInteger(opts.maxChars) && opts.maxChars > 0
    ? opts.maxChars
    : DEFAULT_MAX_CHARS;
  const next = cloneState(state);
  const newestFirst = next.entries.slice().sort((a, b) => b.round - a.round);
  const kept = [];
  let chars = 0;
  for (const e of newestFirst) {
    if (kept.length >= maxEntries) break;
    const cost = e.description.length + 32;
    if (chars + cost > maxChars && kept.length > 0) break;
    kept.push(e);
    chars += cost;
  }
  next.entries = kept.sort(compareEntries);
  return next;
}

function groupEntriesByLocation(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const key = `${entry.location.x}\u0000${entry.location.y}`;
    let group = groups.get(key);
    if (!group) {
      group = { x: entry.location.x, y: entry.location.y, entries: [] };
      groups.set(key, group);
    }
    group.entries.push(entry);
  }
  const ordered = Array.from(groups.values());
  for (const group of ordered) {
    group.entries.sort((a, b) => a.magnification - b.magnification);
    group.round = group.entries.reduce(
      (min, entry) => (entry.round < min ? entry.round : min),
      group.entries[0]?.round ?? 0
    );
  }
  ordered.sort((a, b) => {
    if (a.round !== b.round) return a.round - b.round;
    if (a.x !== b.x) return a.x - b.x;
    return a.y - b.y;
  });
  return ordered;
}

function renderState(state, options) {
  const opts = options || {};
  const pruned = pruneState(state, {
    maxEntries: opts.maxEntries,
    maxChars: opts.maxChars,
  });
  const lines = [];
  lines.push('Analytic state memory (magnification, patch location, description):');
  if (pruned.entries.length === 0) {
    lines.push('- (empty)');
  } else {
    // 同一 patch 位置只打印一次坐标；不同放大倍数是不同条目，按倍数并列。
    for (const group of groupEntriesByLocation(pruned.entries)) {
      const parts = group.entries.map(
        (entry) => `${entry.magnification}x: ${entry.description.replace(/\s+/g, ' ')}`
      );
      lines.push(`- (${group.x}, ${group.y}) | ${parts.join(' | ')}`);
    }
  }
  if (pruned.actions.length > 0) {
    lines.push('Action trace:');
    for (const action of pruned.actions) {
      lines.push(`- round ${action.round}: ${action.action}`);
    }
  }
  return lines.join('\n');
}

// 会话显式记忆存储。session 可以是真实 Session/Agent 句柄或 session.id 字符串；
// 没有真实会话键时读操作返回空状态，绝不退回共享默认桶（旧实现的跨会话泄漏根因）。
function createMemoryStore(options) {
  const opts = options || {};
  const maxEntries = Number.isInteger(opts.maxEntries) && opts.maxEntries > 0
    ? opts.maxEntries
    : DEFAULT_MAX_ENTRIES;
  const maxChars = Number.isInteger(opts.maxChars) && opts.maxChars > 0
    ? opts.maxChars
    : DEFAULT_MAX_CHARS;
  const bySession = new Map();

  function keyOf(session) {
    if (session === undefined || session === null) return undefined;
    if (typeof session === 'string') return session.trim() === '' ? undefined : session.trim();
    // 传 Agent 时优先取其真实 Session 的 id，避免任何 Agent 包装层身份差异。
    if (session.session && typeof session.session.id === 'string' && session.session.id !== '') {
      return session.session.id;
    }
    if (typeof session.id === 'string' && session.id !== '') return session.id;
    if (typeof session.sessionId === 'string' && session.sessionId !== '') return session.sessionId;
    return undefined;
  }

  function requireKey(session) {
    const key = keyOf(session);
    if (key === undefined) {
      throw new TypeError('pathagentStateMemory requires a real session (Session/Agent handle or session id)');
    }
    return key;
  }

  function read(session) {
    const key = keyOf(session);
    if (key === undefined) return createState();
    const saved = bySession.get(key);
    return saved ? cloneState(saved) : createState();
  }

  return {
    keyOf,
    get(session) {
      return read(session);
    },
    set(session, state) {
      bySession.set(requireKey(session), cloneState(state));
    },
    append(session, action, entries) {
      const key = requireKey(session);
      const saved = bySession.get(key);
      const next = appendRound(saved || createState(), action, entries);
      bySession.set(key, next);
      return cloneState(next);
    },
    render(session) {
      const key = keyOf(session);
      const state = key === undefined ? createState() : bySession.get(key) || createState();
      return renderState(state, { maxEntries, maxChars });
    },
    clear(session) {
      bySession.delete(requireKey(session));
    },
    size() {
      return bySession.size;
    },
  };
}

// 从真实 assemble context 解析会话键：宿主以 {agent, scope: agent} 组装，
// 因此可以直接读取真实 Agent 的 session.id；不接受插件配置里的固定键。
function sessionIdOf(contextOrScope) {
  if (contextOrScope === undefined || contextOrScope === null) return undefined;
  const candidate = contextOrScope.agent ?? contextOrScope.scope ?? contextOrScope;
  if (candidate === undefined || candidate === null) return undefined;
  if (typeof candidate === 'string') return candidate;
  if (candidate.session && typeof candidate.session.id === 'string' && candidate.session.id !== '') {
    return candidate.session.id;
  }
  if (typeof candidate.id === 'string' && candidate.id !== '') return candidate.id;
  return undefined;
}

// 宿主 @deepseek-ai/dsh-scope 的作用域上下文是 "带标签的 Context"：
// createScope(ctx, payload) 先 ctx.plugin(scope)，再 ctx.extend({[tag]: payload})。
// 标签符号本身不可导入（Symbol("dsh.scope")，非 Symbol.for），所以按结构识别：
// 上下文自带一个符号属性，其值是该作用域的负载对象，且 payload.ctx 指回这个上下文。
// 应用根上下文永远不算作用域，避免在根上误隐藏服务。
function isScopeTaggedContext(context) {
  if (context === null || (typeof context !== 'object' && typeof context !== 'function')) return false;
  let root;
  try {
    root = context.root;
  } catch {
    return false;
  }
  if (root === context) return false;
  for (const symbol of Object.getOwnPropertySymbols(context)) {
    let payload;
    try {
      payload = context[symbol];
    } catch {
      continue;
    }
    if (payload !== null && typeof payload === 'object' && payload.ctx === context) return true;
  }
  return false;
}

export const name = NAME;
export const inject = ['systemPrompt'];

export function apply(ctx, config) {
  const cfg = config || {};
  const store = createMemoryStore({
    maxEntries: cfg.maxEntries,
    maxChars: cfg.maxChars,
  });
  const order = Number.isFinite(cfg.order) ? cfg.order : 40;

  ctx.systemPrompt.section({
    name: `${PREFIX}.state`,
    order,
    interpolate: false,
    text: (context) => store.render(sessionIdOf(context)),
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}.trace`,
    order: order + 1,
    interpolate: false,
    text: (context) => {
      const key = sessionIdOf(context);
      const state = key === undefined ? createState() : store.get(key);
      return `PathAgent analytic memory: rounds=${state.round}, entries=${state.entries.length}, actions=${state.actions.length}`;
    },
  });

  // 会话记忆句柄只在应用作用域暴露。宿主 dsh-scope 用 ctx.extend({[scope]: payload})
  // 给每个 Agent 上下文打作用域标签（payload.ctx 指回该上下文）；Agent 作用域内的记忆
  // 统一经上面的 systemPrompt 注入读取，因此作用域内读该属性返回 undefined，既不抛出
  // inject 错误，也不交出第二个可变句柄（调用方仍必须显式传真实 Session）。
  // 用 accessor 而非 provide：provide 的实现沿 fiber 链一定被 Agent 子上下文解析到，
  // 解析不到时是 "cannot get property without inject" 异常，两者都不是作用域内可空读取。
  const api = {
    appendRound: (session, action, entries) => store.append(session, action, entries),
    getState: (session) => store.get(session),
    setState: (session, state) => store.set(session, state),
    render: (session) => store.render(session),
    clear: (session) => store.clear(session),
  };
  ctx.accessor(PREFIX, {
    get() {
      return isScopeTaggedContext(this) ? undefined : api;
    },
  });
}

export const __internals = {
  mergeEntries,
  appendRound,
  mergeAllStates,
  pruneState,
  renderState,
  createState,
  createMemoryStore,
  entryKey,
  sessionIdOf,
  isScopeTaggedContext,
};