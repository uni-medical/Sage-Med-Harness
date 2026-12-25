// LOCKED: false
import { createHash } from 'node:crypto';


export const name = 'dsh-degraded-verdict';

export const inject = ['tools', 'loader'];

const TOOL_RECORD = 'dshDegradedVerdict.recordVerdict';
const TOOL_INSPECT = 'dshDegradedVerdict.inspect';
const PLUGIN_RECORD_TYPE = 'plugin:dsh-degraded-verdict/audit';
const AUDIT_SERVICE = 'dshDegradedVerdictAudit';
const MAX_RECORDED_IDS = 1000;

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalStringify(value[k])).join(',') + '}';
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function sha256Hex(input) {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}



function parseRouterInput(args) {
  const parser = args.routerInput;
  if (parser === undefined) return {};
  if (typeof parser === 'string') {
    const text = parser.trim();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (parser && typeof parser === 'object' && !Array.isArray(parser)) return parser;
  return null;
}

function collectConditions(routerInput) {
  const conditions = [];
  const satisfiedIds = [];
  const raw = routerInput && routerInput.degradationConditions;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        conditions.push({ id: item, met: true });
        satisfiedIds.push(item);
      } else if (item && typeof item === 'object') {
        const id = typeof item.id === 'string' && item.id
          ? item.id
          : typeof item.code === 'string' && item.code ? item.code : 'condition-' + (conditions.length + 1);
        const met = item.met !== false && item.triggered !== false;
        conditions.push({ id, met });
        if (met) {
          satisfiedIds.push(id);
        } else if (!met) {
          const failureMarkers = Array.isArray(item.flags) ? item.flags : [];
          if (failureMarkers.includes('failure') || failureMarkers.includes('degraded') || item.status === 'degraded') {
            conditions.push({ id, met: true });
            satisfiedIds.push(id);
          }
        }
      }
    }
  } else if (routerInput && routerInput.degradation && typeof routerInput.degradation === 'object') {
    const degradation = routerInput.degradation;
    const explicitId = typeof degradation.conditionId === 'string' && degradation.conditionId
      ? degradation.conditionId
      : typeof degradation.code === 'string' && degradation.code ? degradation.code : 'degradation.declared';
    const active = degradation.active !== false && degradation.detected !== false && degradation.degraded !== false;
    conditions.push({ id: explicitId, met: active });
    if (active) satisfiedIds.splice(0, satisfiedIds.length, explicitId);
  } else if (routerInput && routerInput.degraded === true) {
    const id = typeof routerInput.degradationReason === 'string' && routerInput.degradationReason
      ? routerInput.degradationReason
      : 'system.degraded';
    conditions.push({ id, met: true });
    satisfiedIds.push(id);
  }
  return { conditions, satisfied: satisfiedIds.length > 0, satisfiedIds };
}

function normalizeTiers(routerInput) {
  const evaluatedTiers = Array.isArray(routerInput?.evaluatedTiers) ? routerInput.evaluatedTiers.map(String) : [];
  const skippedTiers = Array.isArray(routerInput?.skippedTiers) ? routerInput.skippedTiers.map(String) : [];
  return { evaluatedTiers, skippedTiers };
}

function computeDegradedMetadata(routerInput) {
  const { conditions, satisfied, satisfiedIds } = collectConditions(routerInput);
  const { evaluatedTiers, skippedTiers } = normalizeTiers(routerInput);
  if (!satisfied) return null;
  const degradationReasons = satisfiedIds;
  return {
    degraded: true,
    confidenceLevel: 'reduced',
    degradationReasons,
    degradationConditions: conditions,
    evaluatedTiers,
    skippedTiers,
    cascadeContinue: true,
  };
}

function decide(routerInput) {
  const metadata = computeDegradedMetadata(routerInput);
  if (!metadata) {
    return {
      path: 'normal',
      routeVerdict: cloneJson(routerInput),
      degradedMetadata: null,
      shouldRecord: false,
    };
  }
  const routeVerdict = Object.assign({}, cloneJson(routerInput), { degradedMetadata: cloneJson(metadata) });
  return {
    path: 'degraded',
    routeVerdict,
    degradedMetadata: metadata,
    shouldRecord: true,
  };
}

function buildRecordPayload({ invocationId, routerInput, routeVerdict, metadata, now }) {
  const requestSummary = { invocationId };
  const audit = {
    id: 'dv-' + invocationId,
    invocationId,
    recordedAt: now,
    requestSummary,
    routeVerdict: cloneJson(routeVerdict),
    degradedMetadata: cloneJson(metadata),
    evaluatedTiers: metadata.evaluatedTiers,
    skippedTiers: metadata.skippedTiers,
    degradationReasons: metadata.degradationReasons,
    confidenceLevel: metadata.confidenceLevel,
    degraded: true,
    perSignalBreakdown: Array.isArray(routerInput?.signals) ? cloneJson(routerInput.signals) : [],
    rationale: typeof routerInput?.rationale === 'string' ? routerInput.rationale : '',
    decisionDigest: sha256Hex(canonicalStringify({ routeVerdict })),
  };
  return deepFreeze(audit);
}

class MemoryAuditLog {
  constructor() {
    this._seq = 0;
    this._records = new Map();
    this._arr = [];
  }

  get path() {
    return null;
  }

  append(record) {
    const id = record.id;
    if (this._records.has(id)) {
      return this._records.get(id);
    }
    const stored = deepFreeze(Object.assign({}, record, { seq: this._seq++ }));
    this._records.set(id, stored);
    this._arr.push(stored);
    return stored;
  }

  get(id) {
    return this._records.get(id);
  }

  list() {
    return this._arr.slice();
  }
}

export function apply(ctx, config = {}) {
  const state = { enabled: config?.enabled !== false };
  const fileLog = new MemoryAuditLog();
  const invocationIds = new Set();
  const recordedInSession = new Map();

  const auditService = deepFreeze({
    kind: 'degraded-verdict-audit',
    path: null,
    get: (id) => fileLog.get(id) || null,
    list: () => fileLog.list(),
    append: (record) => fileLog.append(record),
  });

  const serviceDisposer = ctx.provide(AUDIT_SERVICE, auditService);

  async function recordIfNeeded(invocationId, routerInput, routeVerdict, metadata, session, agent, emit) {
    if (!metadata) return null;
    let stored = null;
    if (!invocationIds.has(invocationId)) {
      invocationIds.add(invocationId);
      if (invocationIds.size > MAX_RECORDED_IDS) {
        const first = invocationIds.values().next().value;
        invocationIds.delete(first);
      }
      const now = new Date().toISOString();
      const record = buildRecordPayload({ invocationId, routerInput, routeVerdict, metadata, now });
      stored = fileLog.append(record);
    } else {
      stored = fileLog.get('dv-' + invocationId) || fileLog.list().find((entry) => entry.invocationId === invocationId) || null;
    }
    if (stored && session) {
      const key = sessionKeyOf(session) + ':' + stored.id;
      let appendPromise = recordedInSession.get(key);
      if (!appendPromise) {
        appendPromise = appendRecordToSession(session, stored);
        recordedInSession.set(key, appendPromise || Promise.resolve(null));
      }
      if (appendPromise && typeof appendPromise.then === 'function') {
        await appendPromise;
      }
    } else if (stored) {
      await ensureAppendPluginRecord();
    }
    return stored;
  }

  function sessionKeyOf(session) {
    return session && (session.id ?? session.sessionId)
      ? (session.id ?? session.sessionId)
      : 'default';
  }

  function recordInSession(record, session, agent, stored, payloadForEvent) {
    const key = sessionKeyOf(session);
    if (session && typeof session.append === 'function') {
      const pending = appendRecordToSession(session, record);
      if (pending && typeof pending.catch === 'function') {
        pending.catch(() => {});
      }
      recordedInSession.set(key + ':' + record.id, true);
    }
    if (session && stored) {
      const marked = deepFreeze(Object.assign({}, record, { seq: stored.seq }));
      if (!recordedInSession.has(key + ':seq:' + record.id)) {
        recordedInSession.set(key + ':seq:' + record.id, true);
      }
    }
  }

  let appendPluginRecord = null;
  const loader = ctx?.loader;
  let sessionSdkPromise = Promise.resolve(null);
  if (loader && typeof loader.import === 'function') {
    sessionSdkPromise = Promise.resolve()
      .then(() => loader.import('@deepseek-ai/dsh-session'))
      .then((mod) => {
        if (mod && typeof mod.appendPluginRecord === 'function') {
          appendPluginRecord = mod.appendPluginRecord;
        } else if (mod && mod.default && typeof mod.default.appendPluginRecord === 'function') {
          appendPluginRecord = mod.default.appendPluginRecord;
        }
        return mod;
      })
      .catch(() => null);
  }

  async function ensureAppendPluginRecord() {
    if (typeof appendPluginRecord === 'function') return appendPluginRecord;
    const mod = await sessionSdkPromise;
    if (typeof appendPluginRecord !== 'function' && mod) {
      if (typeof mod.appendPluginRecord === 'function') appendPluginRecord = mod.appendPluginRecord;
      else if (mod.default && typeof mod.default.appendPluginRecord === 'function') appendPluginRecord = mod.default.appendPluginRecord;
    }
    return typeof appendPluginRecord === 'function' ? appendPluginRecord : null;
  }

  function appendRecordToSession(session, record) {
    if (!session) return null;
    return ensureAppendPluginRecord()
      .then((fn) => {
        if (typeof fn !== 'function') return null;
        const out = fn(session, PLUGIN_RECORD_TYPE, record);
        if (out && typeof out.catch === 'function') out.catch(() => null);
        return out;
      })
      .catch(() => null);
  }

  function resolveSession(exec) {
    return exec?.agent?.session ?? null;
  }

  function resolveAgent(exec) {
    return exec?.agent ?? null;
  }

  const toolExecute = async (toolName, input, session, agent) => {
    const parsed = toolName === TOOL_INSPECT ? null : parseRouterInput(input);
    if (toolName === TOOL_INSPECT) {
      const targetId = typeof input.invocationId === 'string' ? input.invocationId : null;
      const id = targetId || (typeof input.id === 'string' ? input.id : null);
      if (id) {
        const found = fileLog ? (fileLog.get(id) || fileLog.get('dv-' + id) || fileLog.list().find((entry) => entry.invocationId === id) || null) : null;
        return {
          invocationId: id,
          degraded: found ? true : null,
          evaluatedTiers: found ? found.evaluatedTiers : [],
          skippedTiers: found ? found.skippedTiers : [],
          records: found ? [found] : [],
          source: found ? 'audit-log' : 'none',
        };
      }
      const list = fileLog ? fileLog.list() : [];
      return {
        invocationId: null,
        degraded: list.length > 0 ? true : null,
        evaluatedTiers: list.length > 0 ? list[list.length - 1].evaluatedTiers : [],
        skippedTiers: list.length > 0 ? list[list.length - 1].skippedTiers : [],
        records: list,
        source: list.length > 0 ? 'audit-log' : 'none',
      };
    }
    if (parsed === null) {
      throw new Error('routerInput must be an object or valid JSON object string');
    }
    const decision = decide(parsed);
    if (state.enabled && decision.shouldRecord) {
      await recordIfNeeded(
        input.invocationId,
        parsed,
        decision.routeVerdict,
        decision.degradedMetadata,
        session,
        agent,
      );
      return Object.assign({}, decision.routeVerdict, {
        degraded: true,
        invocationId: input.invocationId,
      });
    }
    if (decision.path === 'normal') {
      return Object.assign({}, decision.routeVerdict, {
        degraded: false,
        invocationId: input.invocationId,
      });
    }
    return Object.assign({}, cloneJson(parsed), {
      degraded: false,
      invocationId: input.invocationId,
    });
  };

  ctx.tools.register({
    name: TOOL_RECORD,
    description: 'Process a routing verdict: when degradation conditions are present, attach reduced-confidence metadata and immutably record the degraded state and evaluated/skipped tiers; otherwise return the verdict unchanged.',
    parameters: {
      type: 'object',
      properties: {
        invocationId: { type: 'string' },
        routerInput: { type: 'object' },
      },
      required: ['invocationId', 'routerInput'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const session = resolveSession(exec);
      const agent = resolveAgent(exec);
      return toolExecute(TOOL_RECORD, args, session, agent);
    },
  });

  ctx.tools.register({
    name: TOOL_INSPECT,
    description: 'Read degraded-verdict audit records to distinguish evaluated tiers from skipped tiers.',
    parameters: {
      type: 'object',
      properties: {
        invocationId: { type: 'string' },
      },
      required: [],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const session = resolveSession(exec);
      const agent = resolveAgent(exec);
      return toolExecute(TOOL_INSPECT, args || {}, session, agent);
    },
  });

  const onSessionEvent = (session, event) => {
    if (!event || event.type !== 'tool/result') return;
    const payload = event.data || {};
    const message = payload.message || {};
    const callId = message.toolCallId || payload.toolCallId;
    if (!callId) return;
    if (!mirroredCalls.has(callId)) return;
    const owner = mirroredCalls.get(callId);
    if (owner.kind === 'external' || owner.kind === 'degraded') {
      const record = owner.record;
      const results = message.content;
      let parsedValue = null;
      if (Array.isArray(results)) {
        for (const part of results) {
          if (part && part.type === 'text' && typeof part.text === 'string') {
            try {
              parsedValue = JSON.parse(part.text);
            } catch {
              parsedValue = null;
            }
          }
        }
      }
      if (parsedValue && parsedValue.degraded === true) {
        if (!record) {
          return;
        }
        const key = sessionKeyOf(session) + ':' + record.id;
        if (recordedInSession.has(key)) {
          mirroredCalls.delete(callId);
          return;
        }
        recordedInSession.set(key, true);
        const storedRecord = record;
        appendRecordToSession(session, storedRecord);
      }
    }
    mirroredCalls.delete(callId);
  };

  const mirroredCalls = new Map();

  const recordToolCalls = (session, event) => {
    if (!event || event.type !== 'tool/call') return;
    const payload = event.data || {};
    if (typeof payload.callId !== 'string' || !payload.callId) return;
    if (payload.name !== TOOL_RECORD) return;
    let parsed = null;
    try {
      parsed = typeof payload.arguments === 'string' ? JSON.parse(payload.arguments) : payload.arguments;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const routerInput = parseRouterInput(parsed);
    if (routerInput === null) return;
    const decision = decide(routerInput);
    if (decision.path !== 'degraded') return;
    if (parsed.invocationId && invocationIds.has(parsed.invocationId)) {
      return;
    }
    const syntheticInput = routerInput;
    const invocationId = typeof parsed.invocationId === 'string' && parsed.invocationId
      ? parsed.invocationId
      : 'call-' + payload.callId;
    if (invocationIds.has(invocationId)) return;
    invocationIds.add(invocationId);
    if (invocationIds.size > MAX_RECORDED_IDS) {
      const first = invocationIds.values().next().value;
      invocationIds.delete(first);
    }
    const now = new Date().toISOString();
    const record = buildRecordPayload({ invocationId, routerInput: syntheticInput, routeVerdict: decision.routeVerdict, metadata: decision.degradedMetadata, now });
    const stored = fileLog.append(record);
    if (session) {
      const key = sessionKeyOf(session) + ':' + record.id;
      if (!recordedInSession.has(key)) {
        const appendPromise = appendRecordToSession(session, stored);
        recordedInSession.set(key, appendPromise || Promise.resolve(null));
        if (appendPromise && typeof appendPromise.catch === 'function') appendPromise.catch(() => null);
      }
    }
  };

  ctx.on('session/event', (session, event) => {
    if (!state.enabled) return;
    if (event && event.type === 'tool/call') recordToolCalls(session, event);
    else if (event && event.type === 'tool/result') onSessionEvent(session, event);
  });

  ctx.on('session/disposed', (session) => {
    const key = sessionKeyOf(session);
    for (const id of Array.from(recordedInSession.keys())) {
      if (id.startsWith(key + ':') || key === 'default') {
        recordedInSession.delete(id);
      }
    }
  });

  ctx.effect(() => () => {
    if (typeof serviceDisposer === 'function') serviceDisposer();
  });

  return undefined;
}
