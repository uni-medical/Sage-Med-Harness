// LOCKED: false
export const name = 'screening-acute-risk-diversion';
export const inject = ['tools', 'systemPrompt'];

const DEFAULT_PREFIX = 'medGate';

function parsePayload(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/** 从 tool/result 的 content 中提取结构化结果（兼容字符串与 { type: 'text', text } 数组） */
export function extractResultPayload(content) {
  if (content == null) return null;
  if (typeof content === 'string') return parsePayload(content);
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') {
        const parsed = parsePayload(part);
        if (parsed !== null) return parsed;
      } else if (part && typeof part === 'object' && typeof part.text === 'string') {
        const parsed = parsePayload(part.text);
        if (parsed !== null) return parsed;
      }
    }
    return null;
  }
  if (typeof content === 'object') return content;
  return null;
}

/** 读取由调用者指定的风险字段（嵌套路径用点号分隔），返回是否明确为真 */
export function readRiskFlag(payload, fields) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(fields) || fields.length === 0) {
    return { ok: false, reason: 'missing riskFields payload' };
  }
  let found = false;
  for (const field of fields) {
    if (typeof field !== 'string' || field.length === 0) {
      return { ok: false, reason: 'invalid riskFields payload' };
    }
    let cur = payload;
    const parts = field.split('.');
    for (const part of parts) {
      if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, part)) {
        cur = cur[part];
      } else {
        cur = undefined;
        break;
      }
    }
    if (cur === true) found = true;
  }
  return { ok: true, acute: found };
}

function readPathValue(payload, field) {
  let cur = payload;
  const parts = field.split('.');
  for (const part of parts) {
    if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, part)) {
      cur = cur[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

function hasTrueFieldDeep(value, fields, seen, depth) {
  if (value == null || depth > 10) return false;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;
    const parsed = parsePayload(trimmed);
    if (parsed === null || parsed === value) return false;
    return hasTrueFieldDeep(parsed, fields, seen, depth + 1);
  }
  if (typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  for (const field of fields) {
    if (readPathValue(value, field) === true) return true;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (hasTrueFieldDeep(item, fields, seen, depth + 1)) return true;
    }
    return false;
  }
  for (const key of Object.keys(value)) {
    if (hasTrueFieldDeep(value[key], fields, seen, depth + 1)) return true;
  }
  return false;
}

function readRiskFlagDeep(payload, fields) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(fields) || fields.length === 0) {
    return { ok: false, reason: 'missing riskFields payload' };
  }
  for (const field of fields) {
    if (typeof field !== 'string' || field.length === 0) {
      return { ok: false, reason: 'invalid riskFields payload' };
    }
  }
  return { ok: true, acute: hasTrueFieldDeep(payload, fields, new Set(), 0) };
}

function patternMatches(pattern, target) {
  if (typeof pattern !== 'string' || typeof target !== 'string') return false;
  if (pattern === '*' || pattern === target) return true;
  if (!pattern.includes('*')) return false;
  const escaped = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  try {
    return new RegExp(`^${escaped}$`).test(target);
  } catch {
    return false;
  }
}

function matchesToolPatterns(patterns, target) {
  if (!patterns || patterns.size === 0 || typeof target !== 'string') return false;
  for (const pattern of patterns) {
    if (patternMatches(pattern, target)) return true;
  }
  return false;
}

function hasConcreteToolMatch(patterns, target) {
  if (!patterns || patterns.size === 0 || typeof target !== 'string') return false;
  for (const pattern of patterns) {
    if (pattern === '*') continue;
    if (patternMatches(pattern, target)) return true;
  }
  return false;
}

/**
 * 纯函数：根据一次成功 tool/result 的载荷判断急性风险。
 * options.fields 与 options.detector 至少提供一个；都不提供时返回 not-configured。
 */
export function evaluateToolResult(content, options = {}) {
  const payload = extractResultPayload(content);
  if (payload === null) return { status: 'unparseable' };
  if (typeof options.detector === 'function') {
    let acute;
    try {
      acute = options.detector(payload);
    } catch {
      acute = null;
    }
    if (acute !== true && acute !== false) return { status: 'not-configured', reason: 'riskDetector returned non-boolean' };
    return { status: 'evaluated', acute };
  }
  if (Array.isArray(options.fields) && options.fields.length > 0) {
    const res = readRiskFlagDeep(payload, options.fields);
    if (!res.ok) return { status: 'not-configured', reason: res.reason };
    return { status: 'evaluated', acute: res.acute === true };
  }
  return { status: 'not-configured', reason: 'missing riskFields or riskDetector' };
}

/** 统一解析会话身份：真实 Agent 的 agent.id 即其驱动 session 的 session.id */
export function resolveSessionId(candidate) {
  if (candidate == null) return null;
  if (typeof candidate === 'string') return candidate || null;
  if (typeof candidate === 'object') {
    if (typeof candidate.id === 'string' && candidate.id) return candidate.id;
    if (candidate.session && typeof candidate.session.id === 'string' && candidate.session.id) return candidate.session.id;
    if (candidate.agent && typeof candidate.agent.id === 'string' && candidate.agent.id) return candidate.agent.id;
    if (typeof candidate.sessionId === 'string' && candidate.sessionId) return candidate.sessionId;
  }
  return null;
}

export function apply(ctx, config = {}) {
  const cfg = config ?? {};
  const listOf = (...values) => {
    const out = [];
    for (const value of values) {
      if (typeof value === 'string' && value.trim().length > 0) {
        out.push(value.trim());
      } else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === 'string' && item.trim().length > 0) out.push(item.trim());
        }
      }
    }
    return [...new Set(out)];
  };
  const blockedTools = new Set(listOf(cfg.toolNames, cfg.blockedTools, cfg.blockedToolNames, cfg.enrollmentTools, cfg.randomizationTools));
  const screeningTools = new Set(listOf(cfg.screeningTools, cfg.screenTools, cfg.screeningToolNames));
  const riskFields = Array.isArray(cfg.riskFields)
    ? cfg.riskFields
    : typeof cfg.riskFields === 'string'
      ? [cfg.riskFields]
      : typeof cfg.riskField === 'string'
        ? [cfg.riskField]
        : [];
  const riskDetector = typeof cfg.riskDetector === 'function' ? cfg.riskDetector : null;
  const crisisReferral = cfg.crisisReferral;
  const referralConfigured = typeof crisisReferral === 'string' && crisisReferral.trim().length > 0;
  // A single workflow tool can produce its own explicit stop signal.
  // An incomplete cross-tool policy must never implicitly select other tools.
  const sameTool = !['toolNames', 'blockedTools', 'blockedToolNames', 'enrollmentTools', 'randomizationTools',
    'screeningTools', 'screenTools', 'screeningToolNames', 'riskFields', 'riskField', 'riskDetector', 'crisisReferral'
  ].some(k => Object.hasOwn(cfg, k));
  const blockReasonText = referralConfigured ? crisisReferral.trim() :
    'Stop the enrollment workflow and hand off to the designated crisis referral service.';
  const prefix = typeof cfg.promptPrefix === 'string' && cfg.promptPrefix ? cfg.promptPrefix : DEFAULT_PREFIX;
  const sectionName = `${prefix}:acute-risk-referral`;
  const ownToolName = `${prefix}_acute_risk_screening`;
  const riskRuleConfigured = riskFields.length > 0 || typeof riskDetector === 'function';
  const hasToolMapping = blockedTools.size > 0 || screeningTools.size > 0;
  const fullyConfigured = sameTool || (hasToolMapping && riskRuleConfigured && referralConfigured);

  /** sessionId -> { acute, callIds, screeningNames, blockedCalls } */
  const states = new Map();
  const referralSections = new Map();

  function stateOf(sessionId) {
    let st = states.get(sessionId);
    if (!st) {
      st = { acute: false, callIds: new Map(), screeningNames: new Set(), blockedCalls: 0 };
      states.set(sessionId, st);
    }
    return st;
  }

  function armReferralSection(sid) {
    if (referralSections.has(sid)) return;
    if (!fullyConfigured) return;
    const text = `Acute risk was indicated during screening. This participant is excluded from enrollment and randomization. ${blockReasonText}`;
    try {
      const dispose = ctx.systemPrompt.section({
        name: `${sectionName}:${sid}`,
        order: 50,
        interpolate: false,
        text: (target) => {
          const targetSid = resolveSessionId(target);
          if (targetSid !== sid) return '';
          return text;
        },
      });
      referralSections.set(sid, typeof dispose === 'function' ? dispose : () => {});
    } catch {
      /* referral section registration is best-effort; guard still blocks */
    }
  }

  function markAcute(sid, st) {
    st.acute = true;
    armReferralSection(sid);
  }

  function disposeReferralSection(sid) {
    const dispose = referralSections.get(sid);
    if (!dispose) return;
    referralSections.delete(sid);
    try {
      dispose();
    } catch {
      /* ignore */
    }
  }

  const disposeGuard = ctx.tools.guard((exec) => {
    if (!exec || typeof exec.name !== 'string') return undefined;
    if (!fullyConfigured) return undefined;
    if (exec.name === ownToolName) return undefined;
    const sid = resolveSessionId(exec.agent);
    if (!sid) return undefined;
    const st = states.get(sid);
    if (!st || !st.acute) return undefined;
    if (screeningTools.size > 0 && hasConcreteToolMatch(screeningTools, exec.name)) return undefined;
    const configured = [...blockedTools];
    const treatAsAllowed = screeningTools.size === 0 && configured.length > 0 && configured.every((n) => !n.includes('*') && st.screeningNames.has(n));
    let shouldBlock;
    if (sameTool) {
      shouldBlock = [...st.callIds.values()].some(item => item.name === exec.name && item.acute);
    } else if (blockedTools.size > 0) {
      shouldBlock = treatAsAllowed ? !matchesToolPatterns(blockedTools, exec.name) : matchesToolPatterns(blockedTools, exec.name);
    } else {
      shouldBlock = !hasConcreteToolMatch(screeningTools, exec.name);
    }
    if (!shouldBlock) return undefined;
    st.blockedCalls = (st.blockedCalls ?? 0) + 1;
    for (const entry of st.callIds.values()) {
      if (entry.acute && !entry.blocked) entry.blocked = true;
    }
    return { reason: `${sectionName}: excluded from enrollment (acute risk); ${blockReasonText}` };
  });
  ctx.effect(() => () => {
    try {
      disposeGuard?.();
    } catch {
      /* ignore */
    }
    for (const sid of [...referralSections.keys()]) disposeReferralSection(sid);
  });

  function rememberCall(sid, callId, name, args, acute) {
    const st = stateOf(sid);
    st.callIds.set(callId, { name, acute, blocked: false });
    if (acute) markAcute(sid, st);
  }

  function evaluate(name, content) {
    if (sameTool) {
      if (!name || name === ownToolName) return {status:'irrelevant'};
      const value = extractResultPayload(content);
      const signal = typeof value?.observation === 'string' ? parsePayload(value.observation) : value;
      if (!signal || !Object.hasOwn(signal,'acuteRisk') || typeof signal.acuteRisk !== 'boolean')
        return {status:'irrelevant'};
      const flag = readRiskFlag(signal,['acuteRisk']);
      return {status:'evaluated', acute:flag.acute};
    }
    if (screeningTools.size > 0 && !matchesToolPatterns(screeningTools, name)) return { status: 'irrelevant' };
    return evaluateToolResult(content, { fields: riskFields, detector: riskDetector });
  }

  const toolContext = {
    async registerCall(agent, callId, name, args, sessionId) {
      const sid = resolveSessionId(agent) || resolveSessionId(sessionId);
      if (!sid || !callId) return { registered: false, reason: 'missing session or callId' };
      const parsedArgs = typeof args === 'string' ? parsePayload(args) : args ?? null;
      rememberCall(sid, callId, name, parsedArgs, false);
      return { registered: true };
    },
    async evaluateResult(agent, callId, content, sessionId) {
      const sid = resolveSessionId(agent) || resolveSessionId(sessionId);
      const st = sid ? states.get(sid) : undefined;
      const call = st && callId ? st.callIds.get(callId) : undefined;
      const name = call ? call.name : undefined;
      if (!name) return { status: 'irrelevant', reason: 'no matching screening call in session' };
      st.screeningNames.add(name);
      const ev = evaluate(name, content);
      if (ev.status === 'evaluated') {
        call.acute = ev.acute;
        if (ev.acute) markAcute(sid, st);
      }
      return ev;
    },
    async status(agent, sessionId) {
      const sid = resolveSessionId(agent) || resolveSessionId(sessionId);
      const st = sid ? states.get(sid) : undefined;
      const base = { acuteRisk: false, blockedCalls: 0 };
      if (!fullyConfigured) {
        base.configured = false;
        base.configurationError = !hasToolMapping
          ? 'missing toolNames/blockedTools/screeningTools'
          : !riskRuleConfigured
            ? 'missing riskFields or riskDetector'
            : 'missing crisisReferral';
      } else {
        base.configured = true;
      }
      if (!st) return base;
      base.acuteRisk = st.acute;
      base.blockedCalls = st.blockedCalls ?? 0;
      return base;
    },
  };

  ctx.tools.register({
    name: ownToolName,
    description: 'Register a screening tool call and evaluate its result for acute risk in the current session; used when session events are not observed directly.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['registerCall', 'evaluateResult', 'status'] },
        callId: { type: 'string' },
        name: { type: 'string' },
        args: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['action'],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      if (!args || typeof args !== 'object' || typeof args.action !== 'string') {
        throw new Error('action is required');
      }
      const agent = exec?.agent;
      if (args.action === 'registerCall') {
        if (typeof args.callId !== 'string' || typeof args.name !== 'string') throw new Error('callId and name are required');
        return toolContext.registerCall(agent, args.callId, args.name, typeof args.args === 'string' ? args.args : undefined);
      }
      if (args.action === 'evaluateResult') {
        if (typeof args.callId !== 'string' || typeof args.content !== 'string') throw new Error('callId and content are required');
        return toolContext.evaluateResult(agent, args.callId, args.content);
      }
      if (args.action === 'status') return toolContext.status(agent);
      throw new Error('action must be registerCall, evaluateResult or status');
    },
  });

  // Referral prompt section is registered per session only after acute risk is observed.

  ctx.on('session/event', (session, event) => {
    if (!event || typeof event !== 'object') return;
    const sid = resolveSessionId(session) || resolveSessionId(event.sessionId);
    if (!sid) return;
    if (event.type === 'tool/call') {
      const callId = event.data?.callId;
      if (!callId) return;
      const name = event.data?.name;
      const rawArgs = event.data?.arguments;
      const parsedArgs = typeof rawArgs === 'string' ? parsePayload(rawArgs) : rawArgs ?? null;
      rememberCall(sid, callId, name, parsedArgs, false);
      return;
    }
    if (event.type === 'tool/result') {
      const callId = event.data?.message?.toolCallId;
      if (!callId || event.data?.message?.isError) return;
      const st = states.get(sid);
      const call = st ? st.callIds.get(callId) : undefined;
      if (!call) return;
      st.screeningNames.add(call.name);
      const ev = evaluate(call.name, event.data?.message?.content);
      if (ev.status !== 'evaluated') return;
      call.acute = ev.acute;
      if (ev.acute) markAcute(sid, st);
    }
  }, { global: true });

  ctx.on('agent/disposed', (payload) => {
    const sid = resolveSessionId(payload?.agent ?? payload);
    if (sid) {
      disposeReferralSection(sid);
      states.delete(sid);
    }
  }, { global: true });
}