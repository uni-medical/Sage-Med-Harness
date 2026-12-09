// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'medagents-versioned-report-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'medagentsVersionedReportMemory';
const SECTION_NAME = `${PREFIX}:currentReport`;
const CONTEXT_NAME = `${PREFIX}:consultationState`;
const SERVICE_KEY = `${PREFIX}Service`;

// Private marker for the per-context runtime. A repeated apply on the same ctx
// (the native profile self-check re-enters apply) reuses the live service
// instead of registering the same service name twice.
const RUNTIME = Symbol('medagentsVersionedReportMemory.runtime');

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_MAX_REPORT_CHARS = 20000;
const DEFAULT_MAX_MOD_CHARS = 4000;
const DEFAULT_MAX_MODS_PER_ROUND = 32;

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const n = Math.trunc(value);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function truncate(text, limit) {
  if (typeof text !== 'string') return '';
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n...[truncated ${text.length - limit} chars]`;
}

/**
 * 纯逻辑：规范化配置。非法输入回退到默认值，不抛错。
 */
export function normalizeConfig(config) {
  const raw = config && typeof config === 'object' ? config : {};
  return {
    maxAttempts: clampInt(raw.maxAttempts, DEFAULT_MAX_ATTEMPTS, 1, 50),
    maxReportChars: clampInt(raw.maxReportChars, DEFAULT_MAX_REPORT_CHARS, 200, 200000),
    maxModChars: clampInt(raw.maxModChars, DEFAULT_MAX_MOD_CHARS, 50, 50000),
    maxModsPerRound: clampInt(raw.maxModsPerRound, DEFAULT_MAX_MODS_PER_ROUND, 1, 500),
    sectionOrder: clampInt(raw.sectionOrder, 40, -1000, 1000),
  };
}

/**
 * 纯逻辑：创建初始状态。R0 必须是非空字符串。
 */
export function createState(initialReport, options = {}) {
  if (!isNonEmptyString(initialReport)) {
    throw new TypeError('initialReport must be a non-empty string');
  }
  const cfg = normalizeConfig(options);
  return {
    id: typeof options.id === 'string' && options.id.trim() ? options.id.trim() : randomUUID(),
    maxAttempts: cfg.maxAttempts,
    maxReportChars: cfg.maxReportChars,
    maxModChars: cfg.maxModChars,
    maxModsPerRound: cfg.maxModsPerRound,
    currentReport: truncate(initialReport, cfg.maxReportChars),
    version: 0,
    attempt: 0,
    consensus: false,
    stopped: false,
    stopReason: null,
    history: [
      {
        version: 0,
        attempt: 0,
        report: truncate(initialReport, cfg.maxReportChars),
        votes: null,
        modifications: [],
        source: 'initial',
      },
    ],
  };
}

/**
 * 纯逻辑：记录一轮投票与修改意见。
 * votes: [{ expert: string, vote: 'yes'|'no', modification?: string }]
 * 返回新的状态对象（不修改入参）。
 */
export function recordRound(state, votes) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  if (state.stopped) {
    throw new Error(`consultation already stopped: ${state.stopReason}`);
  }
  if (!Array.isArray(votes) || votes.length === 0) {
    throw new TypeError('votes must be a non-empty array');
  }

  const normalizedVotes = [];
  const modifications = [];
  let anyNo = false;

  for (const entry of votes) {
    if (!entry || typeof entry !== 'object') {
      throw new TypeError('each vote must be an object');
    }
    const expert = isNonEmptyString(entry.expert) ? entry.expert.trim() : 'unknown-expert';
    const rawVote = typeof entry.vote === 'string' ? entry.vote.trim().toLowerCase() : '';
    if (rawVote !== 'yes' && rawVote !== 'no') {
      throw new TypeError(`vote for ${expert} must be 'yes' or 'no'`);
    }
    const vote = rawVote;
    normalizedVotes.push({ expert, vote });
    if (vote === 'no') {
      anyNo = true;
      if (isNonEmptyString(entry.modification) && modifications.length < state.maxModsPerRound) {
        modifications.push({
          expert,
          text: truncate(entry.modification.trim(), state.maxModChars),
        });
      }
    }
  }

  const attempt = state.attempt + 1;
  const consensus = !anyNo;
  const exhausted = !consensus && attempt >= state.maxAttempts;

  const next = {
    ...state,
    attempt,
    consensus,
    stopped: consensus || exhausted,
    stopReason: consensus ? 'consensus' : exhausted ? 'max-attempts' : null,
    history: state.history.slice(),
  };

  next.history.push({
    version: state.version,
    attempt,
    report: state.currentReport,
    votes: normalizedVotes,
    modifications,
    source: 'vote',
  });

  return next;
}

/**
 * 纯逻辑：应用修订。revision 为新的报告文本（由外部模型生成）。
 * 若上一轮已达成共识或已耗尽轮次，则拒绝修订。
 */
export function applyRevision(state, revision) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  if (state.stopped) {
    throw new Error(`cannot revise a stopped consultation: ${state.stopReason}`);
  }
  if (!isNonEmptyString(revision)) {
    throw new TypeError('revision must be a non-empty string');
  }
  const last = state.history[state.history.length - 1];
  if (!last || last.source !== 'vote') {
    throw new Error('revision requires a preceding recorded vote round');
  }
  if (last.modifications.length === 0) {
    throw new Error('revision requires at least one modification opinion');
  }

  const version = state.version + 1;
  const report = truncate(revision.trim(), state.maxReportChars);
  const history = state.history.slice();
  history.push({
    version,
    attempt: state.attempt,
    report,
    votes: null,
    modifications: [],
    source: 'revision',
  });

  return {
    ...state,
    currentReport: report,
    version,
    history,
  };
}

/**
 * 纯逻辑：生成注入 prompt 的文本。
 */
export function renderReportSection(state) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  const lines = [];
  lines.push('Shared consultation working memory (versioned report).');
  lines.push(`Report version: v${state.version}`);
  lines.push(`Discussion round: ${state.attempt} / ${state.maxAttempts}`);
  lines.push(`Consensus reached: ${state.consensus ? 'yes' : 'no'}`);
  if (state.stopped) {
    lines.push(`Consultation stopped: ${state.stopReason}`);
  }
  lines.push('');
  lines.push('Current report (R_cur):');
  lines.push(state.currentReport);
  return lines.join('\n');
}

/**
 * 纯逻辑：生成状态摘要上下文文本。
 */
export function renderStateContext(state) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  const last = state.history[state.history.length - 1];
  const pendingMods = last && last.source === 'vote' ? last.modifications : [];
  const lines = [];
  lines.push(`Consultation id: ${state.id}`);
  lines.push(`Versions recorded: ${state.history.length}`);
  lines.push(`Pending modification opinions: ${pendingMods.length}`);
  for (const mod of pendingMods) {
    lines.push(`- [${mod.expert}] ${mod.text}`);
  }
  return lines.join('\n');
}

/**
 * 纯逻辑：判断是否应继续循环。
 */
export function shouldContinue(state) {
  if (!state || typeof state !== 'object') return false;
  if (state.stopped) return false;
  return state.attempt < state.maxAttempts;
}

/**
 * 纯逻辑：导出最终报告。
 */
export function finalReport(state) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  return {
    report: state.currentReport,
    version: state.version,
    attempts: state.attempt,
    consensus: state.consensus,
    stopReason: state.stopReason,
  };
}

/**
 * 纯逻辑：从历史中取指定版本。
 */
export function reportAtVersion(state, version) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
    throw new TypeError('version must be a non-negative integer');
  }
  for (let i = state.history.length - 1; i >= 0; i -= 1) {
    if (state.history[i].version === version) {
      return state.history[i].report;
    }
  }
  throw new RangeError(`version ${version} not found in history`);
}

/**
 * Resolve the owning session of one real prompt assembly.
 *
 * DSH's dsh-agent-loop assembles with `{ agent, scope: agent, signal? }` and
 * `AssembleContext` has no `session` field, so the report must be keyed by the
 * real Agent's session. A plain `{ session }` object remains accepted for
 * direct service-level callers. Returns null when the assembly has no owner.
 */
export function resolveAssemblySession(assembleContext) {
  if (!assembleContext || typeof assembleContext !== 'object') return null;
  for (const owner of [assembleContext.agent, assembleContext.scope]) {
    if (!owner || typeof owner !== 'object') continue;
    const session = owner.session;
    if (session && (typeof session === 'object' || typeof session === 'string')) return session;
    if (typeof owner.sessionId === 'string' && owner.sessionId) return owner.sessionId;
  }
  const explicit = assembleContext.session;
  if (explicit && (typeof explicit === 'object' || typeof explicit === 'string')) return explicit;
  return null;
}

/**
 * 创建会话级存储。
 */
function createStore() {
  const bySession = new Map();
  const byId = new Map();

  function keyOf(session) {
    if (!session) return null;
    if (typeof session === 'string') return session;
    if (typeof session.id === 'string' && session.id) return session.id;
    if (session.header && typeof session.header.id === 'string' && session.header.id) {
      return session.header.id;
    }
    return null;
  }

  return {
    keyOf,
    get(session) {
      const key = keyOf(session);
      if (!key) return null;
      return bySession.get(key) || null;
    },
    set(session, state) {
      const key = keyOf(session);
      if (!key) throw new Error('cannot bind consultation state: session has no id');
      bySession.set(key, state);
      byId.set(state.id, state);
      return state;
    },
    getById(id) {
      return byId.get(id) || null;
    },
    clear(session) {
      const key = keyOf(session);
      if (!key) return false;
      const state = bySession.get(key);
      if (state) byId.delete(state.id);
      return bySession.delete(key);
    },
    clearAll() {
      bySession.clear();
      byId.clear();
    },
    list() {
      return Array.from(bySession.values());
    },
  };
}

/** Read the service a previous apply already provided on this ctx, if any. */
function existingService(ctx) {
  try {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
      const found = ctx.reflect.get(SERVICE_KEY);
      if (found) return found;
    }
  } catch {
    // A ctx without service reflection is a fresh registration target.
  }
  return undefined;
}

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }

  const alreadyProvided = existingService(ctx);
  if (alreadyProvided) {
    // Re-entrant apply (the profile already loaded this plugin): reuse the live
    // service and its store; never provide the same service name twice and
    // never register duplicate prompt sections. A later config only updates the
    // defaults used by future create() calls.
    const runtime = alreadyProvided[RUNTIME];
    if (runtime && config !== undefined) {
      runtime.config = normalizeConfig(config);
    }
    return alreadyProvided;
  }

  const runtime = {
    config: normalizeConfig(config),
    store: createStore(),
    registered: false,
  };
  const store = runtime.store;

  const service = {
    create(session, initialReport, options = {}) {
      const extra = options && typeof options === 'object' ? options : {};
      const state = createState(initialReport, { ...runtime.config, ...extra });
      store.set(session, state);
      return state;
    },
    get(session) {
      return store.get(session);
    },
    getById(id) {
      return store.getById(id);
    },
    recordRound(session, votes) {
      const state = store.get(session);
      if (!state) throw new Error('no consultation state bound to session');
      const next = recordRound(state, votes);
      store.set(session, next);
      return next;
    },
    applyRevision(session, revision) {
      const state = store.get(session);
      if (!state) throw new Error('no consultation state bound to session');
      const next = applyRevision(state, revision);
      store.set(session, next);
      return next;
    },
    shouldContinue(session) {
      const state = store.get(session);
      return state ? shouldContinue(state) : false;
    },
    finalReport(session) {
      const state = store.get(session);
      if (!state) throw new Error('no consultation state bound to session');
      return finalReport(state);
    },
    reportAtVersion(session, version) {
      const state = store.get(session);
      if (!state) throw new Error('no consultation state bound to session');
      return reportAtVersion(state, version);
    },
    clear(session) {
      return store.clear(session);
    },
    list() {
      return store.list();
    },
  };

  Object.defineProperty(service, RUNTIME, { value: runtime });

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  const register = () => {
    if (runtime.registered) return;
    runtime.registered = true;
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: runtime.config.sectionOrder,
      text: (assembleContext) => {
        const state = store.get(resolveAssemblySession(assembleContext));
        if (!state) return '';
        return renderReportSection(state);
      },
    });

    if (typeof ctx.systemPrompt.context === 'function') {
      ctx.systemPrompt.context({
        name: CONTEXT_NAME,
        order: runtime.config.sectionOrder + 1,
        text: (assembleContext) => {
          const state = store.get(resolveAssemblySession(assembleContext));
          if (!state) return '';
          return renderStateContext(state);
        },
      });
    }
  };

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      register();
      return () => {
        store.clearAll();
        runtime.registered = false;
      };
    });
  } else {
    register();
  }

  return service;
}

export const __internal = {
  PREFIX,
  SECTION_NAME,
  CONTEXT_NAME,
  SERVICE_KEY,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_MAX_REPORT_CHARS,
  DEFAULT_MAX_MOD_CHARS,
  DEFAULT_MAX_MODS_PER_ROUND,
};