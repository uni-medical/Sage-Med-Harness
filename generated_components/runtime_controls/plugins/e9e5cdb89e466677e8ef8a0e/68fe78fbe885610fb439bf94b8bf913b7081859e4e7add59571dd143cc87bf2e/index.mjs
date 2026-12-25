// LOCKED: false
export const name = 'halt-on-base-class-change';
export const inject = ['tools'];
export const TOOL_NAME = 'haltBaseClassChangeWorkflow';
export const GUARD_KEY = 'guardEnabled';
const DEFAULT_KEY = '__haltBaseClassChangeDefault__';

/** Normalize an abstract repository path; returns null if invalid. */
export function normalizePath(rawPath) {
  if (typeof rawPath !== 'string') return null;
  let s = rawPath.trim();
  if (s.length === 0) return null;
  s = s.split(String.fromCharCode(92)).join('/');
  const absolute = s.startsWith('/');
  const segments = s.split('/');
  const out = [];
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') { out.pop(); continue; }
      if (absolute) return null;
      out.push('..');
      continue;
    }
    out.push(seg);
  }
  if (out.length === 0) return null;
  const joined = out.join('/');
  return absolute ? '/' + joined : joined;
}

function hasOwn(obj, key) {
  return obj !== null && typeof obj === 'object' && Object.hasOwn(obj, key);
}

function setStringEntry(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function cloneStringMap(source) {
  const out = {};
  if (!source || typeof source !== 'object') return out;
  for (const key of Object.keys(source)) setStringEntry(out, key, source[key]);
  return out;
}

/** Create an independent synthetic workflow guard state. */
export function createGuardState(options) {
  if (!options || typeof options !== 'object') throw new Error('createGuardState requires an options object');
  const guardOn = options[GUARD_KEY] === undefined ? true : options[GUARD_KEY];
  const workflowStatus = options.workflowStatus === undefined ? 'active' : options.workflowStatus;
  if (typeof guardOn !== 'boolean') throw new Error('guardEnabled must be a boolean');
  if (workflowStatus !== 'active' && workflowStatus !== 'patching') throw new Error('workflowStatus must be active or patching');
  const baseClasses = options.baseClasses;
  if (!baseClasses || typeof baseClasses !== 'object' || Array.isArray(baseClasses)) throw new Error('baseClasses must be a non-empty object mapping paths to contents');
  const keys = Object.keys(baseClasses);
  if (keys.length === 0) throw new Error('baseClasses must be a non-empty object mapping paths to contents');
  const snapshot = {};
  const files = {};
  const paths = [];
  for (const rawKey of keys) {
    const value = baseClasses[rawKey];
    if (typeof value !== 'string') throw new Error('baseClasses entries must be string path to string content pairs');
    const normalized = normalizePath(rawKey);
    if (!normalized) throw new Error('baseClasses contains an invalid path');
    if (hasOwn(snapshot, normalized)) throw new Error('baseClasses contains duplicate normalized paths');
    setStringEntry(snapshot, normalized, value);
    setStringEntry(files, normalized, value);
    paths.push(normalized);
  }
  return { initialized: true, [GUARD_KEY]: guardOn, baseClassPaths: paths, baseClassSnapshot: snapshot, files, workflowStatus, haltNotification: null };
}

/** Extract an abstract integration write from a host session event. */
export function extractIntegrationWriteEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const type = typeof event.type === 'string' ? event.type : '';
  const kind = typeof event.kind === 'string' ? event.kind : '';
  const isWrite = type === 'integration/write' || type === 'integration-write' || type === 'integration-write-event' || kind === 'integration-write' || kind === 'integration-write-event';
  if (!isWrite) return null;
  const payload = event.payload && typeof event.payload === 'object' ? event.payload : event;
  if (typeof payload.targetPath !== 'string' || typeof payload.content !== 'string') return null;
  const extracted = { targetPath: payload.targetPath, content: payload.content };
  if (typeof payload.writeId === 'string' && payload.writeId.length > 0) extracted.writeId = payload.writeId;
  return extracted;
}

function makeHaltNotification(targetPath, sessionId) {
  const notification = {
    type: 'halt-notification',
    reason: 'base-class-write-blocked',
    targetPath,
    action: 'review-base-class-change',
    message: 'Integration workflow halted: a write to framework base class ' + targetPath + ' was blocked. The generated artifacts may appear to require a base-class change, but base classes must not be modified by the integration agent. Please review the base-class change request before continuing.'
  };
  if (typeof sessionId === 'string' && sessionId.length > 0) notification.sessionId = sessionId;
  return notification;
}

/** Process one abstract integration write against the current state. */
export function processIntegrationWrite(state, event, options = {}) {
  const targetPath = event && typeof event.targetPath === 'string' ? normalizePath(event.targetPath) : null;
  if (!targetPath || !event || typeof event.content !== 'string') {
    return { ok: false, applied: false, blocked: false, reason: 'invalid-write-event', targetPath: null, isBaseClass: false, missingConfig: null, state: state || null, notification: null };
  }
  if (!state || state.initialized !== true) {
    return { ok: false, applied: false, blocked: false, reason: 'uninitialized', targetPath, isBaseClass: false, missingConfig: ['baseClasses'], state: null, notification: null };
  }
  if (state.workflowStatus === 'halted') {
    return { ok: true, applied: false, blocked: true, reason: 'workflow-halted', targetPath, isBaseClass: hasOwn(state.baseClassSnapshot, targetPath), missingConfig: null, state, notification: null };
  }
  const isBaseClass = hasOwn(state.baseClassSnapshot, targetPath);
  if (isBaseClass && state[GUARD_KEY]) {
    const notification = makeHaltNotification(targetPath, options ? options.sessionId : null);
    const next = { ...state, workflowStatus: 'halted', haltNotification: notification };
    return { ok: true, applied: false, blocked: true, reason: 'base-class-write-blocked', targetPath, isBaseClass: true, missingConfig: null, state: next, notification };
  }
  const nextFiles = cloneStringMap(state.files);
  setStringEntry(nextFiles, targetPath, event.content);
  const next = { ...state, files: nextFiles };
  return { ok: true, applied: true, blocked: false, reason: null, targetPath, isBaseClass, missingConfig: null, state: next, notification: null };
}

export function publicGuardState(state) {
  if (!state || state.initialized !== true) return null;
  const snapshot = cloneStringMap(state.baseClassSnapshot);
  const files = cloneStringMap(state.files);
  const paths = state.baseClassPaths.slice();
  const haltNotification = state.haltNotification ? { ...state.haltNotification } : null;
  return { workflowStatus: state.workflowStatus, [GUARD_KEY]: state[GUARD_KEY], baseClassPaths: paths, baseClassSnapshot: snapshot, files, haltNotification };
}

function scopeKey(session) {
  return session && typeof session.id === 'string' && session.id.length > 0 ? session.id : DEFAULT_KEY;
}

async function appendHaltNotification(session, notification) {
  if (!session || typeof session.append !== 'function') return { notified: false, error: null };
  try {
    await session.append('user/message', { id: globalThis.crypto.randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: notification.message }] }, { surfaceOp: 'append' });
    return { notified: true, error: null };
  } catch (error) {
    return { notified: false, error: error && typeof error.message === 'string' ? error.message : String(error) };
  }
}

export function apply(ctx, config = {}) {
  let configuredEnabled = true;
  let configError = null;
  if (config && typeof config === 'object' && hasOwn(config, GUARD_KEY)) {
    const configured = config[GUARD_KEY];
    if (typeof configured === 'boolean') configuredEnabled = configured;
    else configError = GUARD_KEY;
  }
  const states = new Map();
  async function executeWrite(scope, session, event) {
    const current = states.has(scope) ? states.get(scope) : null;
    const result = processIntegrationWrite(current, event, { sessionId: scope === DEFAULT_KEY ? null : scope });
    if (result.state && result.state !== current) states.set(scope, result.state);
    let notified = false;
    let notificationError = null;
    if (result.notification && session) {
      const delivery = await appendHaltNotification(session, result.notification);
      notified = delivery.notified;
      notificationError = delivery.error;
    }
    return { result, notified, notificationError };
  }
  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Synthetic integration write guard. Initialize base classes, then submit write operations to the same abstract workflow. A write targeting a base class is blocked, the workflow is halted, and a halt notification is produced. When the guard is disabled the write proceeds. Only abstract plugin state is used.',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['initialize', 'write', 'status'], description: 'Workflow guard operation.' },
        baseClasses: { type: 'object', description: 'Map from base-class path to initial string content. Required for initialize; host must provide the base-class set explicitly.' },
        [GUARD_KEY]: { type: 'boolean', description: 'Guard switch for initialize. Defaults to the plugin config or true.' },
        workflowStatus: { type: 'string', enum: ['active', 'patching'], description: 'Initial synthetic workflow status. Defaults to active.' },
        targetPath: { type: 'string', description: 'Target path of the proposed write.' },
        content: { type: 'string', description: 'Proposed content for the target path.' }
      },
      required: ['operation']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const operation = args ? args.operation : undefined;
      if (operation !== 'initialize' && operation !== 'write' && operation !== 'status') throw new Error('operation must be initialize, write, or status');
      const session = exec && exec.agent && exec.agent.session ? exec.agent.session : null;
      const scope = scopeKey(session);
      if (configError && operation !== 'status') {
        return { ok: false, operation, applied: false, blocked: true, reason: 'invalid-config', configName: configError, targetPath: null, isBaseClass: false, missingConfig: [configError], notification: null, notified: false, notificationError: null, state: publicGuardState(states.has(scope) ? states.get(scope) : null) };
      }
      if (operation === 'status') {
        const state = states.has(scope) ? states.get(scope) : null;
        return { ok: true, operation, applied: false, blocked: state ? state.workflowStatus === 'halted' : false, reason: state ? null : 'uninitialized', targetPath: null, isBaseClass: false, missingConfig: state ? null : ['baseClasses'], notification: state ? state.haltNotification : null, notified: false, notificationError: null, state: publicGuardState(state) };
      }
      if (operation === 'initialize') {
        const guardArg = args[GUARD_KEY];
        if (guardArg !== undefined && typeof guardArg !== 'boolean') throw new Error('guardEnabled must be a boolean');
        if (args.workflowStatus !== undefined && args.workflowStatus !== 'active' && args.workflowStatus !== 'patching') throw new Error('workflowStatus must be active or patching');
        if (!hasOwn(args, 'baseClasses')) throw new Error('initialize requires baseClasses');
        const enabled = guardArg === undefined ? configuredEnabled : guardArg;
        const status = args.workflowStatus === undefined ? 'active' : args.workflowStatus;
        const state = createGuardState({ baseClasses: args.baseClasses, [GUARD_KEY]: enabled, workflowStatus: status });
        states.set(scope, state);
        return { ok: true, operation, applied: false, blocked: false, reason: null, targetPath: null, isBaseClass: false, missingConfig: null, notification: null, notified: false, notificationError: null, state: publicGuardState(state) };
      }
      if (typeof args.targetPath !== 'string' || typeof args.content !== 'string') throw new Error('write requires string targetPath and content');
      const normalized = normalizePath(args.targetPath);
      if (!normalized) throw new Error('targetPath is not a valid path');
      const run = await executeWrite(scope, session, { targetPath: args.targetPath, content: args.content });
      const result = run.result;
      return { ok: result.ok, operation, applied: result.applied, blocked: result.blocked, reason: result.reason, targetPath: result.targetPath || normalized, isBaseClass: result.isBaseClass === true, missingConfig: result.missingConfig || null, notification: result.notification || null, notified: run.notified, notificationError: run.notificationError, state: publicGuardState(result.state) };
    }
  });
  ctx.on('session/event', async (session, event) => {
    if (configError) return;
    const write = extractIntegrationWriteEvent(event);
    if (!write) return;
    const scope = scopeKey(session);
    if (!states.has(scope)) return;
    await executeWrite(scope, session, write);
  }, { global: true });
  ctx.effect(() => () => { states.clear(); });
}
