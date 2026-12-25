// LOCKED: false
export const name = 'source-date-cutoff-gate';
export const inject = ['tools'];
export const filterToolName = 'source-date-cutoff-gate-filter';
export const acceptToolName = 'source-date-cutoff-gate-accept';

function parseIsoDate(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(s);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1000 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const base = Date.UTC(year, month - 1, day);
  const d = new Date(base);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  if (m[4] === undefined) return base;
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] === undefined ? 0 : Number(m[6]);
  if (hour > 23 || minute > 59 || second > 59) return null;
  const fraction = m[7] === undefined ? 0 : Number((m[7] + '00').slice(0, 3));
  let offsetMinutes = 0;
  const tz = m[8];
  if (tz && tz !== 'Z') {
    const sign = tz[0] === '-' ? -1 : 1;
    const oh = Number(tz.slice(1, 3));
    const om = Number(tz.slice(4, 6));
    if (oh > 23 || om > 59) return null;
    offsetMinutes = sign * (oh * 60 + om);
  }
  return Date.UTC(year, month - 1, day, hour, minute, second, fraction) - offsetMinutes * 60000;
}

function sourceDateMs(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  let found = false;
  let latest = null;
  for (const field of ['publishedDate', 'updatedDate']) {
    const has = Object.prototype.hasOwnProperty.call(source, field);
    const value = has ? source[field] : undefined;
    if (value !== undefined && value !== null) {
      found = true;
      if (typeof value !== 'string' || value.trim() === '') return null;
      const ms = parseIsoDate(value);
      if (ms === null) return null;
      if (latest === null || ms > latest) latest = ms;
    }
  }
  return found ? latest : null;
}

export function resolvePolicy(policy) {
  const enabled = Boolean(policy && policy.enabled === true);
  const raw = policy ? policy.windowStartDate : undefined;
  let hasWindow = false;
  let windowStartDate = null;
  let rawInvalid = false;
  if (raw !== undefined && raw !== null) {
    if (typeof raw === 'string') {
      if (raw.trim() !== '') {
        hasWindow = true;
        windowStartDate = raw;
      }
    } else {
      hasWindow = true;
      rawInvalid = true;
      windowStartDate = String(raw);
    }
  }
  if (!enabled) return { enabled: false, active: false, windowStartDate: windowStartDate, windowInvalid: false, windowStartMs: null };
  if (!hasWindow) return { enabled: true, active: false, windowStartDate: null, windowInvalid: false, windowStartMs: null };
  if (rawInvalid) return { enabled: true, active: true, windowStartDate: windowStartDate, windowInvalid: true, windowStartMs: null };
  const ms = parseIsoDate(windowStartDate);
  if (ms === null) return { enabled: true, active: true, windowStartDate: windowStartDate, windowInvalid: true, windowStartMs: null };
  return { enabled: true, active: true, windowStartDate: windowStartDate, windowInvalid: false, windowStartMs: ms };
}

export function filterSources(sources, policy) {
  if (!Array.isArray(sources)) throw new Error('source-date-cutoff-gate: sources must be an array');
  const resolved = resolvePolicy(policy);
  if (!resolved.active) {
    return { filterApplied: false, windowInvalid: false, windowStartDate: resolved.windowStartDate, excludedCount: 0, sources: sources.slice() };
  }
  if (resolved.windowInvalid) {
    return { filterApplied: true, windowInvalid: true, windowStartDate: resolved.windowStartDate, excludedCount: sources.length, sources: [] };
  }
  const matched = [];
  for (const source of sources) {
    const ms = sourceDateMs(source);
    if (ms !== null && ms < resolved.windowStartMs) matched.push(source);
  }
  return { filterApplied: true, windowInvalid: false, windowStartDate: resolved.windowStartDate, excludedCount: sources.length - matched.length, sources: matched };
}

export function evaluateAcceptance(sources, policy) {
  const filtered = filterSources(sources, policy);
  if (filtered.windowInvalid) {
    return { allowed: false, reason: 'source-date-cutoff-gate: invalid windowStartDate', filterApplied: true, excludedCount: filtered.excludedCount };
  }
  if (filtered.filterApplied && filtered.excludedCount > 0) {
    return { allowed: false, reason: 'source-date-cutoff-gate: ' + filtered.excludedCount + ' source(s) do not strictly predate ' + filtered.windowStartDate, filterApplied: true, excludedCount: filtered.excludedCount };
  }
  return { allowed: true, reason: null, filterApplied: filtered.filterApplied, excludedCount: 0, windowStartDate: filtered.windowStartDate };
}

function parseToolArgs(raw) {
  if (typeof raw === 'string') return JSON.parse(raw);
  return raw;
}

function guardToolCall(exec) {
  if (!exec || exec.name !== acceptToolName) return undefined;
  try {
    const args = parseToolArgs(exec.arguments);
    if (!args || typeof args !== 'object' || Array.isArray(args)) return { reason: 'source-date-cutoff-gate: invalid arguments' };
    const decision = evaluateAcceptance(args.sources, { enabled: args.enabled, windowStartDate: args.windowStartDate });
    return decision.allowed ? undefined : { reason: decision.reason };
  } catch (error) {
    const message = error && typeof error.message === 'string' ? error.message : 'guard evaluation failed';
    return { reason: 'source-date-cutoff-gate: ' + message };
  }
}

function parametersSchema() {
  return {
    type: 'object',
    properties: {
      sources: { type: 'array', items: { type: 'object' }, description: '合成检索返回来源列表，来源可含 publishedDate 或 updatedDate 的 ISO 日期' },
      enabled: { type: 'boolean', description: '运行级日期过滤开关；未提供视为关闭' },
      windowStartDate: { type: 'string', description: '运行者设定的留出窗口起点 ISO 日期或日期时间；不提供则不启用窗口' }
    },
    required: ['sources']
  };
}

function outputSpec() {
  return { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] };
}

export function apply(ctx, config = {}) {
  const disposeGuard = ctx.tools.guard(guardToolCall);
  if (typeof disposeGuard === 'function') {
    ctx.effect(() => () => { disposeGuard(); });
  }
  ctx.tools.register({
    name: filterToolName,
    description: '按运行设定的留出窗口起点过滤合成检索来源：开启且有窗口时仅保留发表或更新日期严格早于起点的来源，关闭或未设窗口时原样返回。',
    parameters: parametersSchema(),
    output: outputSpec(),
    execute: async (args) => filterSources(args.sources, { enabled: args.enabled, windowStartDate: args.windowStartDate })
  });
  ctx.tools.register({
    name: acceptToolName,
    description: '将检索来源接入后续推理的受守卫动作：开启且存在不早于留出窗口起点的来源时由工具守卫拒绝。',
    parameters: parametersSchema(),
    output: outputSpec(),
    execute: async (args) => {
      const decision = evaluateAcceptance(args.sources, { enabled: args.enabled, windowStartDate: args.windowStartDate });
      if (!decision.allowed) {
        return { allowed: false, reason: decision.reason, filterApplied: decision.filterApplied, excludedCount: decision.excludedCount };
      }
      return { allowed: true, acceptedCount: args.sources.length, filterApplied: decision.filterApplied, windowStartDate: decision.windowStartDate };
    }
  });
  return undefined;
}