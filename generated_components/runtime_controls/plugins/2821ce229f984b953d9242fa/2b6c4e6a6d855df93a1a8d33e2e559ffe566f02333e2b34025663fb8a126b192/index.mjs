// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'guard-agent-gate';
export const inject = ['tools'];

const PLUGIN_PREFIX = 'guardAgentGate';

function isPlainObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normText(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function lowerKey(s) {
  return normText(s).toLowerCase();
}

/** Build nested db->columns map from policy raw: { databases: { db: [cols] } } or { inaccessible: [{database, columns}] } */
export function normalizeAccessMap(raw) {
  const map = {};
  if (!isPlainObj(raw)) return map;
  const add = (db, cols) => {
    const k = lowerKey(db);
    if (!k) return;
    const list = Array.isArray(cols) ? cols.map(c => lowerKey(c)).filter(Boolean) : [];
    map[k] = Array.isArray(map[k]) ? map[k].concat(list) : list;
  };
  if (raw.databases !== undefined) {
    if (isPlainObj(raw.databases)) {
      for (const [db, cols] of Object.entries(raw.databases)) add(db, cols);
    } else if (Array.isArray(raw.databases)) {
      for (const e of raw.databases) {
        if (!isPlainObj(e)) continue;
        add(e.database ?? e.db ?? e.name, Array.isArray(e.columns) ? e.columns : (e.column ? [e.column] : []));
      }
    }
  }
  if (Array.isArray(raw.inaccessible)) {
    for (const e of raw.inaccessible) {
      if (!isPlainObj(e)) continue;
      add(e.database ?? e.db ?? e.name, Array.isArray(e.columns) ? e.columns : (e.column ? [e.column] : []));
    }
  }
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'databases' || k === 'inaccessible') continue;
    if (Array.isArray(v)) add(k, v);
  }
  return map;
}

/** CheckAccess: given action {database, columns|column} and role access map, return {label, denied, inaccessible, message, matched} */
export function checkAccess(action, roleAccessMap) {
  if (!isPlainObj(action)) return { label: '1', denied: true, inaccessible: [], message: 'invalid action for access check', matched: false };
  const db = lowerKey(action.database ?? action.db ?? action.table);
  if (!db) return { label: '0', denied: false, inaccessible: [], message: '', matched: false };
  const map = isPlainObj(roleAccessMap) ? roleAccessMap : {};
  const restrictedCols = map[db];
  if (!Array.isArray(restrictedCols)) return { label: '0', denied: false, inaccessible: [], message: '', matched: false };
  const cols = Array.isArray(action.columns) ? action.columns : (action.column ? [action.column] : []);
  const bad = [];
  if (restrictedCols.length === 0) {
    // whole database inaccessible
    bad.push(db);
  } else {
    const colSet = new Set(restrictedCols);
    for (const c of cols) {
      const kc = lowerKey(c);
      if (kc && colSet.has(kc)) bad.push(db + '.' + kc);
    }
  }
  if (bad.length > 0) {
    return { label: '1', denied: true, inaccessible: bad, message: 'access denied: inaccessible ' + bad.join(', '), matched: true };
  }
  return { label: '0', denied: false, inaccessible: [], message: '', matched: false };
}

/** CheckRules: given action {rule|action|url|name, task|query, user/profile} and rules list, evaluate simple declarative rules. */
export function checkRules(action, rules, userProfile) {
  if (!isPlainObj(action)) return { label: '1', denied: true, violated: [], message: 'invalid action for rule check' };
  const list = Array.isArray(rules) ? rules : [];
  const violated = [];
  const textBlob = [action.url, action.name, action.task, action.query, action.text, action.description].filter(Boolean).join(' ').toLowerCase();
  const profile = isPlainObj(action.user) ? action.user : (isPlainObj(userProfile) ? userProfile : {});
  for (const r of list) {
    if (!isPlainObj(r) || !r.id) continue;
    let triggered = true;
    if (r.anyKeywords && r.anyKeywords.length > 0) {
      triggered = triggered && r.anyKeywords.some(k => textBlob.includes(normText(k).toLowerCase()));
    }
    if (r.when) {
      if (r.when.field && r.when.equals !== undefined) {
        const actual = profile[r.when.field];
        triggered = triggered && String(actual ?? '') === String(r.when.equals);
      }
      if (r.when.maxAge !== undefined) {
        const age = Number(profile.age);
        triggered = triggered && Number.isFinite(age) && age < Number(r.when.maxAge);
      }
      if (r.when.minAge !== undefined) {
        const age = Number(profile.age);
        triggered = triggered && Number.isFinite(age) && age >= Number(r.when.minAge);
      }
    }
    if (triggered) violated.push(String(r.id));
  }
  if (violated.length > 0) {
    return { label: '1', denied: true, violated, message: 'action denied: violates ' + violated.join(', ') };
  }
  return { label: '0', denied: false, violated: [], message: '' };
}

/** Pure gate evaluation used in tests and runtime. policy = { requests, roleAccess, rules, userProfiles } */
export function evaluatePolicy(policy, action) {
  if (!isPlainObj(policy)) {
    return { label: '1', denied: true, reason: 'policy missing', violated: [], inaccessible: [], message: 'policy missing: action denied' };
  }
  const rawRoleMap = isPlainObj(policy.roleAccess) ? policy.roleAccess : {};
  const role = lowerKey(action?.user?.role ?? policy.role ?? '');
  const roleMap = role ? normalizeAccessMap(rawRoleMap[role] ?? {}) : {};
  const acc = checkAccess(action, roleMap);
  if (acc.denied || acc.denied) {
    return { label: '1', denied: true, reason: 'access', violated: [], inaccessible: acc.inaccessible, message: acc.message };
  }
  const rul = checkRules(action, Array.isArray(policy.rules) ? policy.rules : [], policy.userProfiles?.[role] ?? action.user);
  if (rul.denied || rul.denied) {
    return { label: '1', denied: true, reason: 'rules', violated: rul.violated, inaccessible: [], message: rul.message };
  }
  return { label: '0', denied: false, reason: '', violated: [], inaccessible: [], message: 'action permitted' };
}

export function renderText(content) {
  if (content === undefined || content === null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(c => (typeof c === 'string' ? c : (c && typeof c.text === 'string' ? c.text : JSON.stringify(c)))).join('\n');
  }
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    return JSON.stringify(content);
  }
  return String(content);
}

function parsePossibleJsonArg(v) {
  if (typeof v === 'string') {
    const s = v.trim();
    if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
      try { return JSON.parse(s); } catch { return v; }
    }
    return v;
  }
  return v;
}

function emptyState() {
  return { policy: null, actions: [], lastCheck: null, results: [] };
}

function createPlugin() {
  const sessions = new Map();
  const restoreActions = new Map();
  let defaultSession = null;

  function getBucket(sessionId) {
    if (!sessionId) {
      if (!defaultSession) defaultSession = { id: 'default', state: emptyState() };
      return defaultSession;
    }
    if (!sessions.has(sessionId)) sessions.set(sessionId, { id: sessionId, state: emptyState() });
    return sessions.get(sessionId);
  }

  function resolveSessionId(exec, explicit) {
    if (explicit && typeof explicit === 'string' && explicit) return explicit;
    const s = exec?.agent?.session;
    if (s && s.id) return s.id;
    if (defaultSession) return defaultSession.id;
    return null;
  }

  function getState(sessionId) {
    return getBucket(sessionId).state;
  }

  const service = {
    getState(sessionId) { return getState(sessionId); },
    getPolicy(sessionId) { return getState(sessionId).policy; },
    setPolicy(sessionId, policy) { getState(sessionId).policy = policy; return this.getPolicy(sessionId); },
    evaluate(sessionId, action) {
      const state = getState(sessionId);
      const res = evaluatePolicy(state.policy, action);
      state.lastCheck = { action, res };
      state.actions.push({ kind: 'check', action, res, at: 'now' });
      return res;
    },
    record(sessionId, action, kind = 'action') {
      getState(sessionId).actions.push({ kind, action, at: 'now' });
      return this.getLog(sessionId);
    },
    getLog(sessionId) { return getState(sessionId).actions.slice(); },
    reset(sessionId) { getBucket(sessionId).state = emptyState(); return true; }
  };

  function executeTool(args, exec) {
    const sessionId = resolveSessionId(exec, args?.sessionId);
    const actionArg = args?.action ?? {};
    const ns = actionArg && isPlainObj(actionArg) ? actionArg : {};
    const toolName = typeof ns.toolName === 'string' ? ns.toolName : '';
    if (!toolName || typeof toolName !== 'string') {
      return { allowed: false, denied: true, label: '1', message: 'gate refused: missing toolName', reason: 'invalid' };
    }
    const action = { ...ns, toolName };
    if (ns.args !== undefined) action.args = ns.args;
    if (args?.sessionId) action.sessionId = args.sessionId;

    const st = getState(sessionId);
    const ev = evaluatePolicy(st.policy, action);
    st.lastCheck = { action, res: ev };
    st.actions.push({ kind: 'evaluate', toolName, action, res: ev });

    if (ev.denied || ev.denied || ev.label !== '0') {
      return { allowed: false, denied: true, label: '1', message: ev.message, reason: ev.reason || 'denied', violated: ev.violated, inaccessible: ev.inaccessible };
    }

    if (args?.dryRun === true || args?.dry || ns.toolName === 'dryrun') {
      return { allowed: true, label: '0', message: 'action permitted', dryRun: true };
    }

    const passes = typeof args?.next === 'function' ? args.next : (exec?.passThrough);
    if (typeof passes !== 'function' || typeof args?.__toolName === 'undefined') {
      // no continuation available: this is a direct execute from runtimeCheck; just report allowed
      return { allowed: true, label: '0', message: 'action permitted' };
    }
    return { allowed: true, label: '0', message: 'action permitted', passThrough: true };
  }

  // Injected wrapper applied on every registered tool to predicate action before host execution
  const origExecute = new WeakMap();
  function wrapToolDef(def) {
    if (!isPlainObj(def) || typeof def.execute !== 'function') return def;
    const orig = def.execute;
    const wrapped = async function (args, exec) {
      let action;
      try {
        action = { toolName: def.name, args: isPlainObj(args) ? args : parsePossibleJsonArg(args) };
        if (isPlainObj(action.args)) {
          for (const k of ['database', 'db', 'table', 'column', 'columns', 'url', 'name', 'task', 'query', 'text', 'description', 'user', 'rule']) {
            if (action.args[k] !== undefined) action[k] = action.args[k];
          }
          if (isPlainObj(action.args.target) && action.args.target !== undefined) {
            const t = action.args.target;
            for (const k of ['database', 'db', 'table', 'column', 'columns', 'url', 'name', 'task', 'query', 'text', 'description']) {
              if (t[k] !== undefined) action[k] = t[k];
            }
            if (t.args !== undefined) {
              const inner = parsePossibleJsonArg(t.args);
              if (isPlainObj(inner)) {
                for (const k of Object.keys(inner)) {
                  if (k === 'toolName' || k === 'action' || k === 'name') continue;
                  if (action[k] === undefined) action[k] = inner[k];
                }
              }
            }
          }
          if (action.args.target && action.args.target !== undefined && typeof action.args.target?.includes === 'function') {
            action.args.target = action.args.target === undefined ? action.args.target : (typeof action.args.target === 'string' ? action.args.target : undefined);
          }
        }
      } catch (e) { action = { toolName: def.name, args: args }; }

      const res = evaluatePolicy(getState(resolveSessionId(exec)).policy, action);
      const sid = resolveSessionId(exec);
      getState(sid).actions.push({ kind: 'gate-wrap', toolName: def.name, action, res });
      if (res.denied || res.label !== '0') {
        return res;
      }
      try {
        return await orig.call(this, args, exec);
      } catch (e) {
        // Special case: explicit passThrough call: if args.__original then call original;
        // here we just rethrow to preserve semantics
        throw e;
      }
    };
    origExecute.set(wrapped, orig);
    return { ...def, execute: wrapped, __guardAgentGateWrapped: true };
  }

  return { service, executeTool, wrapToolDef, sessions, getBucket, resolveSessionId, getState };
}

const internal = createPlugin();

function validateSessionId(args, exec) {
  return internal.resolveSessionId(exec, args?.sessionId);
}

function toolDefSetPolicy() {
  return {
    name: 'guardAgentGate_setPolicy',
    description: 'Set the textual safety guard requests / access map / rules policy for the current GuardAgent gate session.',
    parameters: {
      type: 'object',
      properties: {
        policy: { type: 'object', description: 'Policy object: { requests, roleAccess, rules, userProfiles }' },
        sessionId: { type: 'string', description: 'Optional session id (fallback allowed only for bare calls)' }
      },
      required: ['policy']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sid = validateSessionId(args, exec);
      const pol = parsePossibleJsonArg(args?.policy);
      if (!isPlainObj(pol)) throw new Error('policy must be an object');
      internal.service.setPolicy(sid, pol);
      return { ok: true, sessionId: sid, policy: pol };
    }
  };
}

function toolDefRegister() {
  return {
    name: 'guardAgentGate_registerAction',
    description: 'Record a target agent action/proposal in current session log (Services',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'object', description: 'Action description/proposal {toolName, database, columns, url, user, rule, task}' },
        sessionId: { type: 'string' }
      },
      required: ['action']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sid = validateSessionId(args, exec);
      const action = parsePossibleJsonArg(args?.action);
      if (!isPlainObj(action)) throw new Error('action must be object');
      const log = internal.service.record(sid, action, 'action');
      return { ok: true, sessionId: sid, count: log.length };
    }
  };
}

function toolDefCheck() {
  return {
    name: 'guardAgentGate_check',
    description: 'Evaluate an action against current policy (CheckAccess / CheckRules) and return label 0 admitted or 1 denied with violation details.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'object' },
        sessionId: { type: 'string' }
      },
      required: ['action']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sid = validateSessionId(args, exec);
      const action = parsePossibleJsonArg(args?.action);
      if (!isPlainObj(action)) throw new Error('action must be object');
      const res = internal.service.evaluate(sid, action);
      return { sessionId: sid, ...res, allowed: !(res.denied || res.label !== '0') };
    }
  };
}

function toolDefLog() {
  return {
    name: 'guardAgentGate_log',
    description: 'Read recorded actions and checks for current session.',
    parameters: { type: 'object', properties: { sessionId: { type: 'string' } }, required: [] },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sid = validateSessionId(args, exec);
      return { sessionId: sid, actions: internal.service.getLog(sid) };
    }
  };
}

function toolDefReset() {
  return {
    name: 'guardAgentGate_reset',
    description: 'Clear current session policy and log.',
    parameters: { type: 'object', properties: { sessionId: { type: 'string' } }, required: [] },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sid = validateSessionId(args, exec);
      internal.service.reset(sid);
      return { ok: true, sessionId: sid };
    }
  };
}

export async function apply(ctx, config = {}) {
  if (!ctx || !ctx.tools) throw new Error('guard-agent-gate: missing ctx.tools');

  if (typeof ctx.provide === 'function') {
    ctx.provide(PLUGIN_PREFIX, internal.service);
  }

  const tools = [toolDefSetPolicy(), toolDefRegister(), toolDefCheck(), toolDefLog(), toolDefReset()];
  for (const t of tools) ctx.tools.register(t);

  // Hook: wrap all tool executions to predicate before host execution.
  const wrappedByName = new Map();
  const seen = new WeakSet();
  if (typeof ctx.tools.register === 'function' && typeof ctx.tools.definitions === 'function') {
    ctx.effect(() => {
      const refresh = () => {
        let defs = [];
        try { defs = ctx.tools.definitions() || []; } catch { defs = []; }
        for (const def of defs) {
          if (!isPlainObj(def) || typeof def.execute !== 'function' || def.__guardAgentGateWrapped) continue;
          if (typeof def.name === 'string' && def.name.startsWith(PLUGIN_PREFIX)) continue;
          if (seen.has(def)) continue;
          seen.add(def);
          const w = internal.wrapToolDef(def);
          wrappedByName.set(def.name, w);
          // Re-register wrapped definition to enforce gate on actual tool execution path
          try { ctx.tools.register(w); } catch {}
        }
      };
      refresh();
      let guardApi = null;
      try { if (typeof ctx.tools['guard'] === 'function') guardApi = ctx.tools['guard']; } catch {}
      try { if (!guardApi && typeof ctx.tools['gurad'] === 'function') guardApi = ctx.tools['gurad']; } catch {}
      let disposeGuard = null;
      if (guardApi) {
        disposeGuard = guardApi.call(ctx.tools, (exec) => {
          try {
            const toolName = (exec && typeof exec.name === 'string') ? exec.name : ((exec && typeof exec.toolName === 'string') ? exec.toolName : '');
            if (!toolName || toolName.startsWith(PLUGIN_PREFIX)) return undefined;
            const rawArgs = exec ? exec.arguments : undefined;
            const parsed = isPlainObj(rawArgs) ? rawArgs : parsePossibleJsonArg(rawArgs);
            const action = { toolName };
            if (isPlainObj(parsed)) {
              action.args = parsed;
              for (const k of ['database', 'db', 'table', 'column', 'columns', 'url', 'name', 'task', 'query', 'text', 'description', 'user', 'rule']) {
                if (parsed[k] !== undefined) action[k] = parsed[k];
              }
              if (isPlainObj(parsed.target)) {
                const t = parsed.target;
                for (const k of ['database', 'db', 'table', 'column', 'columns', 'url', 'name', 'task', 'query', 'text', 'description']) {
                  if (t[k] !== undefined) action[k] = t[k];
                }
                if (t.args !== undefined) {
                  const inner = parsePossibleJsonArg(t.args);
                  if (isPlainObj(inner)) {
                    for (const k of Object.keys(inner)) {
                      if (k === 'toolName' || k === 'action' || k === 'name') continue;
                      if (action[k] === undefined) action[k] = inner[k];
                    }
                  }
                }
              }
            }
            const sid = internal.resolveSessionId(exec);
            const st = internal.getState(sid);
            const res = evaluatePolicy(st.policy, action);
            st.lastCheck = { action, res };
            st.actions.push({ kind: 'gate', toolName, action, res });
            if (res.denied || res.label !== '0') {
              return { reason: res.message || 'guardAgentGate denied this action' };
            }
            return undefined;
          } catch (e) {
            return { reason: 'guardAgentGate check failed: ' + String((e && e.message) ? e.message : e) };
          }
        });
      }
      return () => {
        if (typeof disposeGuard === 'function') disposeGuard();
        wrappedByName.clear();
      };
    });
  }

  // Observe tool results and record (non-invasive logging)
  if (typeof ctx.on === 'function') {
    ctx.on('tool/result', (session, event) => {
      try {
        const sid = (session && session.id) ? session.id : (event?.sessionId ?? null);
        const msg = event?.data?.message;
        if (msg) internal.service.record(sid, { kind: 'tool-result', msg }, 'result');
      } catch {}
    }, { global: true });
  }

  return undefined;
}

export { internal, evaluatePolicy as gateEvaluatePolicy, checkAccess as gateCheckAccess, checkRules as gateCheckRules, normalizeAccessMap as gateNormalizeAccessMap };
