// LOCKED: false
export const name = 'metatool-call-timing-control';
export const inject = ['tools'];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readNeedValue(value) {
  if (!isObject(value)) return undefined;
  if (value.needsToolAssessment === true || value.neesToolAssessment === true) return true;
  if (value.needsToolAssessment === false || value.neesToolAssessment === false) return false;
  return undefined;
}

function readNeedFlag(event) {
  if (!isObject(event)) return undefined;
  const top = readNeedValue(event);
  if (top !== undefined) return top;
  const data = event.data;
  if (isObject(data)) {
    const fromData = readNeedValue(data);
    if (fromData !== undefined) return fromData;
    const meta = data.metatoolCallTiming;
    if (isObject(meta)) {
      const fromMeta = readNeedValue(meta);
      if (fromMeta !== undefined) return fromMeta;
    }
  }
  return undefined;
}

function readRequirement(event) {
  if (isObject(event.requirment)) return event.requirment;
  if (isObject(event.requirement)) return event.requirement;
  const data = event.data;
  if (isObject(data) && isObject(data.requirment)) return data.requirment;
  if (isObject(data) && isObject(data.requirement)) return data.requirement;
  return null;
}

export function extractTrigger(event) {
  if (!isObject(event)) return null;
  const type = event.type;
  if (type === 'user-request') {
    if (readNeedFlag(event) === false) return null;
    return { trigger: 'user-request' };
  }
  if (type === 'user/message') {
    if (readNeedFlag(event) === true) return { trigger: 'user-request' };
    return null;
  }
  if (type === 'capability-gap' || type === 'capability-gap-event') {
    return { trigger: 'capability-gap', requirement: readRequirement(event) };
  }
  return null;
}

function normalizeRequirement(requirement) {
  if (!isObject(requirement)) return { valid: false, reason: 'requirement must be an object' };
  let requiredToolName = null;
  if (requirement.requiredToolName !== undefined) {
    if (typeof requirement.requiredToolName !== 'string' || requirement.requiredToolName.length === 0) {
      return { valid: false, reason: 'requiredToolName must be a non-empty string' };
    }
    requiredToolName = requirement.requiredToolName;
  }
  let requiredCapabilities = [];
  if (requirement.requiredCapabilities !== undefined) {
    if (!Array.isArray(requirement.requiredCapabilities) || requirement.requiredCapabilities.length === 0) {
      return { valid: false, reason: 'requiredCapabilities must be a non-empty array of strings' };
    }
    const caps = [];
    for (const cap of requirement.requiredCapabilities) {
      if (typeof cap !== 'string' || cap.length === 0) {
        return { valid: false, reason: 'requiredCapabilities must be a non-empty array of strings' };
      }
      caps.push(cap);
    }
    requiredCapabilities = caps;
  }
  if (requiredToolName === null && requiredCapabilities.length === 0) {
    return { valid: false, reason: 'requirement must name a tool or at least one capability' };
  }
  return { valid: true, requiredToolName, requiredCapabilities };
}

function normalizeTools(toolSet) {
  let raw = toolSet;
  if (isObject(raw) && Array.isArray(raw.tools)) raw = raw.tools;
  if (!Array.isArray(raw)) return [];
  const tools = [];
  for (const item of raw) {
    if (isObject(item) && typeof item.name === 'string' && item.name.length > 0) tools.push(item);
  }
  return tools;
}

export function matchRequirement(requirement, toolSet = []) {
  const norm = normalizeRequirement(requirement);
  if (!norm.valid) {
    return {
      status: 'invalid-requirement',
      selectedTool: null,
      candidates: [],
      reason: norm.reason
    };
  }
  const tools = normalizeTools(toolSet);
  const candidates = [];
  for (const tool of tools) {
    if (norm.requiredToolName !== null && tool.name !== norm.requiredToolName) continue;
    if (norm.requiredCapabilities.length > 0) {
      const caps = tool.capabilities;
      if (!Array.isArray(caps)) continue;
      let all = true;
      for (const cap of norm.requiredCapabilities) {
        if (caps.indexOf(cap) === -1) {
          all = false;
          break;
        }
      }
      if (!all) continue;
    }
    candidates.push(tool);
  }
  let status = 'unmatched';
  let selectedTool = null;
  if (candidates.length === 1) {
    status = 'selected';
    selectedTool = candidates[0];
  } else if (candidates.length > 1) {
    status = 'ambiguous';
  }
  return {
    status,
    selectedTool,
    candidates,
    requirement: {
      requiredToolName: norm.requiredToolName,
      requiredCapabilities: norm.requiredCapabilities
    }
  };
}

export function evaluateMetaTool(event, toolSet = []) {
  const trig = extractTrigger(event);
  if (!trig) return { triggered: false };
  const eventId = (isObject(event) && typeof event.id === 'string' && event.id.length > 0)
    ? event.id
    : globalThis.crypto.randomUUID();
  const record = {
    eventId,
    trigger: trig.trigger,
    decisionSource: 'meta-tool',
    shouldCallTool: true,
    callTiming: 'now'
  };
  if (trig.trigger === 'capability-gap') {
    const match = matchRequirement(trig.requirement, toolSet);
    if (match.status === 'invalid-requirement') {
      record.shouldCallTool = false;
      record.callTiming = 'blocked';
      record.reason = match.reason;
      record.demandMatch = {
        status: 'invalid-requirement',
        selectedTool: null,
        candidates: []
      };
    } else {
      record.requirement = match.requirement;
      record.demandMatch = {
        status: match.status,
        selectedTool: match.selectedTool,
        candidates: match.candidates
      };
    }
  }
  return {
    triggered: true,
    accepted: record.shouldCallTool === true,
    eventId,
    record
  };
}

export function apply(ctx, config = {}) {
  const recordsBySession = new Map();

  function sessionKey(session) {
    const sid = session && session.id;
    return (typeof sid === 'string' && sid.length > 0) ? sid : '__default__';
  }

  function appendRecord(key, record) {
    let list = recordsBySession.get(key);
    if (!list) {
      list = [];
      recordsBySession.set(key, list);
    }
    list.push(record);
  }

  function eventTools(event) {
    if (!isObject(event)) return null;
    if (Array.isArray(event.tools)) return event.tools;
    if (Array.isArray(event.toolSet)) return event.toolSet;
    if (isObject(event.toolSet) && Array.isArray(event.toolSet.tools)) return event.toolSet.tools;
    const data = event.data;
    if (isObject(data)) {
      if (Array.isArray(data.tools)) return data.tools;
      if (Array.isArray(data.toolSet)) return data.toolSet;
      if (isObject(data.toolSet) && Array.isArray(data.toolSet.tools)) return data.toolSet.tools;
    }
    return null;
  }

  function availableTools(agent, providedTools, event) {
    if (Array.isArray(providedTools)) return providedTools;
    if (isObject(providedTools) && Array.isArray(providedTools.tools)) return providedTools.tools;
    const fromEvent = eventTools(event);
    if (fromEvent) return fromEvent;
    const defs = ctx.tools.definitions(agent);
    if (!Array.isArray(defs)) return [];
    const tools = [];
    for (const def of defs) {
      if (!isObject(def) || typeof def.name !== 'string' || def.name.length === 0) continue;
      tools.push({
        name: def.name,
        description: typeof def.description === 'string' ? def.description : '',
        capabilities: Array.isArray(def.capabilities) ? def.capabilities.slice() : []
      });
    }
    return tools;
  }

  function processEvent(event, sessionId, agent, providedTools, allowDefault) {
    const trigger = extractTrigger(event);
    if (!trigger) return { triggered: false };
    const tools = trigger.trigger === 'capability-gap'
      ? availableTools(agent, providedTools, event)
      : [];
    const evaluation = evaluateMetaTool(event, tools);
    if (!evaluation.triggered) return evaluation;
    let key = (typeof sessionId === 'string' && sessionId.length > 0) ? sessionId : null;
    if (key === null && allowDefault) key = '__default__';
    if (key !== null) appendRecord(key, evaluation.record);
    return {
      ...evaluation,
      scope: key === null ? 'none' : (key === '__default__' ? 'default' : 'session')
    };
  }

  ctx.tools.register({
    name: 'metatool_call_timing_control',
    description: 'MeNTi meta-tool 调用时机与需求匹配控制。user-request 事件或带显式 ne... 标记的 user/message 由 meta-tool 判定 callTiming=now。capability-gap 或 capability-gap-event 接收 requirment 中的 requiredToolName 或 requiredCapabilities，在 tools 参数、event.tools、event.toolSet 或当前宿主工具定义中匹配；唯一候选返回 selected，多候选返回 ambiguous，无候选返回 unmatched，非法需求返回 blocked。',
    parameters: {
      type: 'object',
      properties: {
        event: {
          type: 'object',
          description: '抽象事件对象。user-request 或 user/message；ne... 为布尔标记；capability-gap 或 capability-gap-event；requirment 为需求对象；也可在 event 内带 tools 或 toolSet。'
        },
        tools: {
          type: 'array',
          items: { type: 'object' },
          description: '可选合成工具集，元素为对象，至少含 name；按需求匹配时含 capabilities 字符串数组。'
        }
      },
      required: ['event']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isObject(args.event)) throw Error('event must be an object');
      return processEvent(args.event, exec?.agent?.session?.id, exec?.agent, args.tools, true);
    }
  });

  ctx.tools.register({
    name: 'metatool_read_timing_state',
    description: '读取当前会话或裸调隔离默认状态中记录的 eventId、meta-tool 调用时机判定与需求匹配结果。',
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (_args, exec) => {
      const key = sessionKey(exec?.agent?.session);
      const list = recordsBySession.get(key);
      return {
        scope: key === '__default__' ? 'default' : 'session',
        records: list ? list.slice() : []
      };
    }
  });

  ctx.on('session/event', (session, event) => {
    if (!isObject(event)) return;
    if (event.type === 'session/end' || event.type === 'session/close') {
      if (session && typeof session.id === 'string' && session.id.length > 0) {
        recordsBySession.delete(session.id);
      }
      return;
    }
    processEvent(event, session?.id, undefined, null, false);
  }, { global: true });

  ctx.effect(() => () => {
    recordsBySession.clear();
  });
}
