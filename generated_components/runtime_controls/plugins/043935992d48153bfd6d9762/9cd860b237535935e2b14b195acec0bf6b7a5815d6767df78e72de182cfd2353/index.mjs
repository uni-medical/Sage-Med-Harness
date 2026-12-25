// LOCKED: false
export const name = 'gate-repair-by-diagnostic-result';
export const inject = ['tools'];

export const REPAIR_ORDER = Object.freeze(['spike', 'ghosting', 'noise', 'bias']);
export const diagnosticToolName = 'gate-repair-diagnostic-result-record';
export const repaireToolName = 'gate-repair-call';

const DEFAULT_SESSION_KEY = '__rgate_default_session__';
const diagnosticToState = new Map([['yes', 'yes'], ['no', 'no'], ['present', 'yes'], ['absent', 'no']]);

export function createGateState() {
  return { sessions: new Map() };
}

function asObject(rawArgs) {
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      return null;
    } catch {
      return null;
    }
  }
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
  return null;
}

export function parseDiagnosticEvent(rawArgs) {
  const args = asObject(rawArgs);
  if (!args) return null;
  const version = args.version;
  const artifact = args.artifact;
  const rawResult = args.result;
  const result = typeof rawResult === 'string' ? diagnosticToState.get(rawResult) : undefined;
  if (typeof version !== 'string' || version.length === 0) return null;
  if (typeof artifact !== 'string' || !REPAIR_ORDER.includes(artifact)) return null;
  if (!result) return null;
  return { version, artifact, result };
}

export function parseRepairRequest(rawArgs) {
  const args = asObject(rawArgs);
  if (!args) return null;
  const version = args.version;
  const artifact = args.artifact;
  if (typeof version !== 'string' || version.length === 0) return null;
  if (typeof artifact !== 'string' || !REPAIR_ORDER.includes(artifact)) return null;
  return { version, artifact };
}

function getRecord(state, sessionKey, version, artifact, create) {
  if (!state || !(state.sessions instanceof Map)) return null;
  let versions = state.sessions.get(sessionKey);
  if (!versions) {
    if (!create) return null;
    versions = new Map();
    state.sessions.set(sessionKey, versions);
  }
  let artifactMap = versions.get(version);
  if (!artifactMap) {
    if (!create) return null;
    artifactMap = new Map();
    versions.set(version, artifactMap);
  }
  let record = artifactMap.get(artifact);
  if (!record) {
    if (!create) return null;
    record = { diagnostic: null, repairCalled: false };
    artifactMap.set(artifact, record);
  }
  return record;
}

export function resolveSessionKey(exec) {
  const agent = exec && typeof exec === 'object' ? exec.agent : null;
  const session = agent?.session;
  const sessionId = session?.sessionId;
  const headerId = session?.header?.id;
  const headerSessionId = session?.header?.sessionId;
  const raw = typeof session === 'string'
    ? session
    : (session?.id ?? sessionId ?? headerId ?? headerSessionId ?? agent?.sessionId);
  if (typeof raw === 'string' && raw.length > 0) return raw;
  if (session && typeof session === 'object') return session;
  return DEFAULT_SESSION_KEY;
}

export function processToolCall(state, sessionKey, toolName, rawArgs, gateEnabled = true) {
  if (toolName !== diagnosticToolName && toolName !== repaireToolName) {
    return { allowed: true };
  }
  if (toolName === diagnosticToolName) {
    const event = parseDiagnosticEvent(rawArgs);
    if (!event) return { allowed: false, reason: 'REPAIR_GATE: invalid diagnostic-result event' };
    const record = getRecord(state, sessionKey, event.version, event.artifact, true);
    if (!record) return { allowed: false, reason: 'REPAIR_GATE: gate state unavailable' };
    record.diagnostic = event.result;
    return { allowed: true };
  }
  const request = parseRepairRequest(rawArgs);
  if (!request) return { allowed: false, reason: 'REPAIR_GATE: invalid call arguments' };
  if (gateEnabled === false) return { allowed: true };
  const record = getRecord(state, sessionKey, request.version, request.artifact, false);
  if (!record || !record.diagnostic) {
    return { allowed: false, reason: 'REPAIR_GATE: no diagnostic result for ' + request.artifact + ' on ' + request.version };
  }
  if (record.diagnostic !== 'yes') {
    return { allowed: false, reason: 'REPAIR_GATE: diagnostic result is no for ' + request.artifact + ' on ' + request.version };
  }
  if (record.repairCalled) {
    return { allowed: false, reason: 'REPAIR_GATE: call already admitted for ' + request.artifact + ' on ' + request.version };
  }
  record.repairCalled = true;
  return { allowed: true };
}

export function apply(ctx, config = {}) {
  const gateEnabled = config?.gateEnabled !== false;
  const state = createGateState();

  const disposeGuard = ctx.tools.guard(exec => {
    const sessionKey = resolveSessionKey(exec);
    const outcome = processToolCall(state, sessionKey, exec?.name, exec?.arguments, gateEnabled);
    return outcome.allowed ? undefined : outcome.reason;
  });

  const disposeDiagnostic = ctx.tools.register({
    name: diagnosticToolName,
    description: 'Record a synthetic diagnostic-result event for one synthetic artifact on a version handle. result yes/present means present; no/absent means absent. This records gate state only and does not run MRI diagnosis.',
    parameters: {
      type: 'object',
      properties: {
        version: { type: 'string', description: 'Version handle used as the state key.' },
        artifact: { type: 'string', enum: REPAIR_ORDER, description: 'One repairable artifact in the fixed order spike, ghosting, noise, bias.' },
        result: { type: 'string', enum: ['yes', 'no', 'present', 'absent'], description: 'Diagnostic result: yes/present or no/absent.' }
      },
      required: ['version', 'artifact', 'result']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async args => {
      const event = parseDiagnosticEvent(args);
      if (!event) throw new Error('invalid diagnostic-result event');
      return { type: 'diagnostic-result', version: event.version, artifact: event.artifact, result: event.result };
    }
  });

  const disposeRepair = ctx.tools.register({
    name: repaireToolName,
    description: 'Request one synthetic repaire-call event for an artifact on a version. The tools guard admits it only when that version and artifact have a yes diagnostic result and no call has yet been admitted; no volume or clinical action is performed.',
    parameters: {
      type: 'object',
      properties: {
        version: { type: 'string', description: 'Version handle of the version being repaired.' },
        artifact: { type: 'string', enum: REPAIR_ORDER, description: 'One repairable artifact in the fixed order spike, ghosting, noise, bias.' }
      },
      required: ['version', 'artifact']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async args => {
      const request = parseRepairRequest(args);
      if (!request) throw new Error('invalid call arguments');
      return { type: 'repair-call', version: request.version, artifact: request.artifact };
    }
  });

  ctx.effect(() => () => {
    if (typeof disposeGuard === 'function') disposeGuard();
    if (typeof disposeDiagnostic === 'function') disposeDiagnostic();
    if (typeof disposeRepair === 'function') disposeRepair();
    state.sessions.clear();
  });
}