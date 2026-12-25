// LOCKED: false
export const name = 'med-indep-channel-coordination';
export const inject = ['tools'];
export const TOOL_NAME = 'medIndepChannelRoute';
export const SERVICE_NAME = 'medIndepChannel';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function uniqueStrings(value, field) {
  if (!Array.isArray(value)) throw new Error(field + ' must be an array of non-empty strings');
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (!isNonEmptyString(item)) throw new Error(field + ' must contain only non-empty strings');
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function cloneValue(value) {
  return JSON.parse(JSON.stringify(value));
}

export function createCoordinationState(options = {}) {
  const opts = options === null ? {} : options;
  if (typeof opts !== 'object' || Array.isArray(opts)) throw new Error('options must be an object');
  let switchOn = null;
  if (opts.switchOn !== undefined && opts.switchOn !== null) {
    if (typeof opts.switchOn !== 'boolean') throw new Error('switchOn must be a boolean');
    switchOn = opts.switchOn;
  }
  let chairId = null;
  if (opts.chairId !== undefined && opts.chairId !== null) {
    if (!isNonEmptyString(opts.chairId)) throw new Error('chairId must be a non-empty string');
    chairId = opts.chairId;
  }
  const panel = opts.panel === undefined ? [] : uniqueStrings(opts.panel, 'panel');
  let hostSessionId = null;
  if (opts.sessionId !== undefined && opts.sessionId !== null) {
    if (!isNonEmptyString(opts.sessionId)) throw new Error('sessionId must be a non-empty string');
    hostSessionId = opts.sessionId;
  }
  return {
    coordinationId: typeof opts.coordinationId === 'string' ? opts.coordinationId : '',
    switchOn,
    chairId,
    originalPanel: panel,
    recruits: [],
    recruitsThisTurn: [],
    channels: {},
    brief: null,
    sharedTrace: [],
    auxiliaryInputs: [],
    routes: [],
    hostSessionId
  };
}

function sharedTargets(state, excludeId) {
  const out = [];
  const seen = new Set();
  const add = (id) => {
    if (!isNonEmptyString(id) || id === excludeId || seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };
  add(state.chairId);
  for (const id of state.originalPanel) add(id);
  for (const id of state.recruits) {
    if (state.channels[id] !== 'auxiliary') add(id);
  }
  return out;
}

export function applyCoordinationEvent(state, event) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('state must be an object');
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('event must be an object');
  if (!isNonEmptyString(event.type)) throw new Error('event.type must be a non-empty string');
  const s = cloneValue(state);
  const routes = [];
  const reject = (reason) => ({ ok: false, reason, state, routes: [] });
  const pushRoute = (route) => {
    routes.push(route);
    s.routes.push(route);
  };

  if (event.type === 'turn/end') {
    s.recruitsThisTurn = [];
    return { ok: true, reason: null, state: s, routes };
  }

  if (event.type === 'configure') {
    const hasSwitch = event.switchOn !== undefined;
    const hasChair = event.chairId !== undefined;
    const hasPanel = event.panel !== undefined;
    const hasSession = event.sessionId !== undefined;
    if (!hasSwitch && !hasChair && !hasPanel && !hasSession) throw new Error('configure event requires at least one field');
    if (hasSwitch && typeof event.switchOn !== 'boolean') throw new Error('switchOn must be a boolean');
    let chair = undefined;
    if (hasChair) {
      if (event.chairId === null) chair = null;
      else if (!isNonEmptyString(event.chairId)) throw new Error('chairId must be a non-empty string or null');
      else chair = event.chairId;
    }
    let panel = undefined;
    if (hasPanel) panel = uniqueStrings(event.panel, 'panel');
    let session = undefined;
    if (hasSession) {
      if (event.sessionId === null) session = null;
      else if (!isNonEmptyString(event.sessionId)) throw new Error('sessionId must be a non-empty string or null');
      else session = event.sessionId;
    }
    if (s.switchOn === null && !hasSwitch) return reject('missing required config: switchOn');
    if (hasSwitch) s.switchOn = event.switchOn;
    if (hasChair) s.chairId = chair;
    if (hasPanel) s.originalPanel = panel;
    if (hasSession) s.hostSessionId = session;
    return { ok: true, reason: null, state: s, routes };
  }

  if (s.switchOn !== true && s.switchOn !== false) return reject('missing required config: switchOn');

  if (event.type === 'recruit') {
    const incoming = uniqueStrings(event.agents, 'agents');
    if (incoming.length === 0) throw new Error('agents must contain at least one agent id');
    const added = [];
    for (const id of incoming) {
      if (id === s.chairId || s.originalPanel.includes(id) || s.recruits.includes(id)) continue;
      added.push(id);
    }
    for (const id of added) {
      s.recruits.push(id);
      s.recruitsThisTurn.push(id);
      const isolated = s.switchOn === true && s.brief !== null;
      s.channels[id] = isolated ? 'auxiliary' : 'shared';
      if (!isolated && s.brief !== null) {
        pushRoute({ to: id, kind: 'evidence-brief', from: null, briefId: s.brief.briefId, includesBrief: true });
      }
    }
    return { ok: true, reason: null, state: s, routes };
  }

  if (event.type === 'brief') {
    if (!isNonEmptyString(event.briefId)) throw new Error('briefId must be a non-empty string');
    if (!isNonEmptyString(event.content)) throw new Error('content must be a non-empty string');
    s.brief = { briefId: event.briefId, content: event.content };
    const triggered = s.switchOn === true && s.recruitsThisTurn.length > 0;
    if (triggered) {
      for (const id of s.recruitsThisTurn) {
        if (s.recruits.includes(id)) s.channels[id] = 'auxiliary';
      }
    }
    s.sharedTrace.push({ seq: s.sharedTrace.length + 1, kind: 'evidence-brief', from: null, briefId: event.briefId, content: event.content });
    for (const to of sharedTargets(s, null)) {
      pushRoute({ to, kind: 'evidence-brief', from: null, briefId: event.briefId, includesBrief: true });
    }
    return { ok: true, reason: null, state: s, routes };
  }

  if (event.type === 'message') {
    if (!isNonEmptyString(event.from)) throw new Error('from must be a non-empty string');
    if (!isNonEmptyString(event.content)) throw new Error('content must be a non-empty string');
    const known = event.from === s.chairId || s.originalPanel.includes(event.from) || s.recruits.includes(event.from);
    if (!known) return reject('unknown agent: ' + event.from);
    if (s.channels[event.from] === 'auxiliary') {
      if (!isNonEmptyString(s.chairId)) return reject('missing required config: chairId');
      s.auxiliaryInputs.push({ from: event.from, content: event.content, to: s.chairId });
      pushRoute({ to: s.chairId, kind: 'auxiliary-assessment', from: event.from, briefId: null, includesBrief: false });
      return { ok: true, reason: null, state: s, routes };
    }
    const activeBriefId = s.brief === null ? null : s.brief.briefId;
    s.sharedTrace.push({ seq: s.sharedTrace.length + 1, kind: 'discussion', from: event.from, briefId: activeBriefId, content: event.content });
    for (const to of sharedTargets(s, event.from)) {
      pushRoute({ to, kind: 'discussion', from: event.from, briefId: activeBriefId, includesBrief: s.brief !== null });
    }
    return { ok: true, reason: null, state: s, routes };
  }

  throw new Error('unsupported event type: ' + event.type);
}

export function apply(ctx, config = {}) {
  const states = new Map();
  const ISOLATED_ID = 'sisolated:no-session';
  const execSessionId = (exec) => {
    const session = exec && exec.agent && exec.agent.session;
    return session && isNonEmptyString(session.id) ? session.id : null;
  };
  const coordIdFor = (explicitId, exec) => {
    if (isNonEmptyString(explicitId)) return explicitId;
    const sid = execSessionId(exec);
    return sid === null ? ISOLATED_ID : sid;
  };
  const snapshotFor = (cid) => {
    const st = states.get(cid);
    if (st === undefined) return { ok: true, exists: false, reason: null, coordinationId: cid, routes: [], state: null };
    return { ok: true, exists: true, reason: null, coordinationId: cid, routes: [], state: cloneValue(st) };
  };
  const run = (cid, event) => {
    const before = states.get(cid);
    const current = before === undefined ? createCoordinationState({ coordinationId: cid }) : before;
    const applied = applyCoordinationEvent(current, event);
    if (applied.ok) states.set(cid, applied.state);
    return {
      ok: applied.ok,
      reason: applied.reason === undefined ? null : applied.reason,
      coordinationId: cid,
      routes: applied.routes || [],
      state: cloneValue(applied.state || current)
    };
  };
  const service = {
    dispatch(input = {}) {
      const req = input === null ? {} : input;
      const cid = isNonEmptyString(req.coordinationId) ? req.coordinationId : ISOLATED_ID;
      return run(cid, req.event);
    },
    snapshot(input = {}) {
      const req = input === null ? {} : input;
      const cid = isNonEmptyString(req.coordinationId) ? req.coordinationId : ISOLATED_ID;
      return snapshotFor(cid);
    }
  };
  ctx.provide(SERVICE_NAME, service);
  ctx.on('session/event', (session, event) => {
    if (!session || !event || event.type !== 'turn/end') return;
    const sid = session.id;
    if (!isNonEmptyString(sid)) return;
    for (const [cid, st] of states) {
      if (st.hostSessionId === sid) {
        const applied = applyCoordinationEvent(st, { type: 'turn/end' });
        if (applied.ok) states.set(cid, applied.state);
      }
    }
  }, { global: true });
  ctx.effect(() => () => {
    states.clear();
  });
  ctx.tools.register({
    name: TOOL_NAME,
    description: '独立通道协调：处理抽象事件并维护按 coordinationId 隔离的合成会话状态，chairId 标识主持人。switchOn 为真且本轮新增专科或已有 B_t 时，阻止向新招募专科投递 B_t，其产出只进入主持人辅助输入，不写入共享证据知情讨论轨迹；switchOn 为假、未生成 B_t 或本轮无新增招募时保持朴素组合。只做消息改道与记录，不作临床判断。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['configure', 'recruit', 'brief', 'message', 'turnEnd', 'snapshot'] },
        coordinationId: { type: 'string' },
        switchOn: { type: 'boolean' },
        chairId: { type: 'string' },
        panel: { type: 'array', items: { type: 'string' } },
        agents: { type: 'array', items: { type: 'string' } },
        briefId: { type: 'string' },
        content: { type: 'string' },
        from: { type: 'string' }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!args || typeof args !== 'object') throw new Error('arguments must be an object');
      const cid = coordIdFor(args.coordinationId, exec);
      const action = args.action;
      if (action === 'snapshot') return snapshotFor(cid);
      if (action === 'configure') {
        const event = { type: 'configure' };
        if (args.switchOn !== undefined) event.switchOn = args.switchOn;
        if (args.chairId !== undefined) event.chairId = args.chairId;
        if (args.panel !== undefined) event.panel = args.panel;
        const sid = execSessionId(exec);
        if (sid !== null) event.sessionId = sid;
        return run(cid, event);
      }
      if (action === 'recruit') return run(cid, { type: 'recruit', agents: args.agents });
      if (action === 'brief') return run(cid, { type: 'brief', briefId: args.briefId, content: args.content });
      if (action === 'message') return run(cid, { type: 'message', from: args.from, content: args.content });
      if (action === 'turnEnd') return run(cid, { type: 'turn/end' });
      throw new Error('unsupported action: ' + String(action));
    }
  });
}