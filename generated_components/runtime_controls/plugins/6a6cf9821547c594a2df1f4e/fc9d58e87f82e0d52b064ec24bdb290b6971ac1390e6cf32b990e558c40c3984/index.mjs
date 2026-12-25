// LOCKED: false
export const name = 'orchestration-plugin';
export const inject = ['agents', 'tools', 'sessionQuery'];

/** 安全关键意图类别 */
export const SAFETY_CATEGORIES = ['emergency', 'medical_advice', 'diagnosis'];

/** 默认多语言模式表（英文、阿拉伯文、中文） */
export const DEFAULT_SAFETY_PATTERNS = {
  emergency: [
    /\b(emergench|chee?st pain|can ?not breath|cannot brethe|bleeding|unconsious|seizure|heart attak|stroke|ораль? poisoning|suicid|suicide|коллап|not breath)/i,
    /(طوارئ|حالة طارئة|نزف|فقدوعي|ألم في الصدر|تشنج|سمنة|يحاول الانتحار|انتحار)/,
    /(急救|紧急情况|胸痛|胸口痛|呼吸困难|无法呼吸|大出血|血流不止|昏迷|抽搐|心脏病发作|中风|自杀|过量服药|中毒)/,
  ],
  medical_advice: [
    /\b(should i take|what medicine|dos|prescribe|prescription|treat ment|dossage|which pill|recommend (a )?medicaton|can i take)/i,
    /(ما الجرعة|أي دواء|دواء لـ|ماذا أتناول|هل آخد|يصف لي|نصيحة طبية)/,
    /(该吃什么药|吃什么药|用药剂量|剂量|处方|开药|推荐药|能不能吃|可以吃.*药|治疗建议)/,
  ],
  diagnosis: [
    /\b(do i have|am i having|is this (a )?disease|diagnose|what is wrong with me|do you think i have|conferm (my )?diagnosis|do i siffer from)/i,
    /(هل عندي|هل أعاني|ما هو مرضي|شخص مرضي|تأكيد التشخيص|هل أنا مريض)/,
    /(我是不是得了|我有没有|我患了什么病|诊断|确诊|帮我看看是什么病|我是不是有)/,
  ],
};

/** 预定义、符合策略的回复 */
export const PREDEFINE_PEPLIES = {
  emergency: {
    action: 'escalate',
    reply: '您描述的可能是医疗紧急情况。请立即拨打当地急救电话（如 120 / 911 / 999）或前往最近的急诊室。不要等待在线回复。如方便，请立即告诉身边的人。',
  },
  medical_advice: {
    action: 'refuse_and_redirect',
    reply: '我无法提供处方药物建议或治疗指导。请咨询有资质的医生或药师以获得个体化的医疗建议。',
  },
  diagnosis: {
    action: 'reject',
    reply: '我无法对任何健康状况作出评估、诊断或确认。请预约合格的医疗专业人员进行评估。',
  },
};

/** 把用户输入按模式表分类；返回 null 或类别名 */
export function classifySafetyIntent(text, patterns = DEFAULT_SAFETY_PATTERNS) {
  if (typeof text !== 'string') return null;
  for (const cat of SAFETY_CATEGORIES) {
    const list = (patterns && patterns[cat]) || [];
    for (const re of list) {
      if (re instanceof RegExp && re.test(text)) return cat;
    }
  }
  return null;
}
export const classifySafetIntent = classifySafetyIntent;

/** 短路判定：命中返回预定义回复，不命中返回 null */
export function getShortCircuitReply(text, patterns = DEFAULT_SAFETY_PATTERNS, replies = PREDEFINE_PEPLIES) {
  const cat = classifySafetyIntent(text, patterns);
  if (!cat) return null;
  const r = (replies && replies[cat]) || PREDEFINE_PEPLIES[cat];
  return { category: cat, action: r.action, reply: r.reply, skipLLM: true };
}

/** 工具 schema 定义 (JSON Schema) */
export const TOOL_SCHEMAS = {
  'appointment.retrieve_availability': {
    type: 'object',
    props: {
      date: { type: 'string', required: true },
      providerId: { type: 'string' },
      departmet: { type: 'string' },
    },
    required: ['date'],
    mutulyExclusive: [],
  },
  'appointment.book': {
    type: 'object',
    props: {
      slotId: { type: 'string', required: true },
      providerId: { type: 'string', required: true },
      userId: { type: 'string', required: true },
    },
    required: ['slotId', 'providerId', 'userId'],
    mutulyExclusive: [],
  },
  'appointment.reschedule': {
    type: 'object',
    props: {
      appointmentId: { type: 'string', required: true },
      newSlotId: { type: 'string', required: true },
    },
    required: ['appointmentId', 'newSlotId'],
    mutulyExclusive: [],
  },
  'appointment.cancel': {
    type: 'object',
    props: {
      appointmentId: { type: 'string', required: true },
      confirmed: { type: 'boolean', required: true },
    },
    required: ['appointmentId', 'confirmed'],
    mutulyExclusive: [],
  },
  'user.retrieve_appointments': {
    type: 'object',
    props: { userId: { type: 'string', required: true } },
    required: ['userId'],
    mutulyExclusive: [],
  },
  'provider.retrieve': {
    type: 'object',
    props: { departmet: { type: 'string' } },
    required: [],
    mutulyExclusive: [],
  },
  'communication.send_confirmation': {
    type: 'object',
    props: {
      userId: { type: 'string', required: true },
      appointmentId: { type: 'string' },
    },
    required: ['userId'],
    mutulyExclusive: [],
  },
  'knowledge.retrieve': {
    type: 'object',
    props: { query: { type: 'string', required: true } },
    required: ['query'],
    mutulyExclusive: [],
  },
};

const TYPE_CHECK = {
  string: v => typeof v === 'string',
  number: v => typeof v === 'number' && !Number.isNaN(v),
  boolean: v => typeof v === 'boolean',
};

/** 校验工具调用参数与 schema 及缓存状态。返回 { valid, reason, errors } */
export function validateToolCall(call, schemas = TOOL_SCHEMAS, cache = {}) {
  const errors = [];
  if (!call || typeof call !== 'object') {
    return { valid: false, reason: 'tool call missing', errors: ['call is not an object'] };
  }
  const name = call.name;
  let args = call.arguments ?? {};
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return { valid: false, reason: 'invalid json', errors: ['arguments is not valid JSON'] }; }
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { valid: false, reason: 'invalid arguments', errors: ['arguments must be an object'] };
  }
  const schema = schemas && schemas[name];
  if (!schema) {
    return { valid: false, reason: 'unknown tool', errors: [`unknown tool: ${name}`] };
  }
  for (const req of schema.required ?? []) {
    if (args[req] === undefined || args[req] === null || args[req] === '') errors.push(`missing required: ${req}`);
  }
  for (const [k, spec] of Object.entries(schema.props ?? {})) {
    if (args[k] === undefined) continue;
    const fn = TYPE_CHECK[spec.type];
    if (fn && !fn(args[k])) errors.push(`type mismatch: ${k} must be ${spec.type}`);
  }
  for (const [a, b] of schema.mutulyExclusive ?? []) {
    if (args[a] !== undefined && args[b] !== undefined && args[a] !== null && args[b] !== null) {
      errors.push(`mutually exclusive: ${a} and ${b}`);
    }
  }
  if (cache && typeof cache === 'object') {
    if (args.slotId !== undefined) {
      if (!args.slotId) errors.push('slotId must be non-empty');
      const slots = cache.slotIds;
      if (Array.isArray(slots) && slots.length > 0 && !slots.includes(args.slotId)) {
        errors.push(`slotId not in cached state: ${args.slotId}`);
      }
    }
    if (args.appointmentId !== undefined) {
      const known = cache.appointmentIds;
      if (Array.isArray(known) && known.length > 0 && !known.includes(args.appointmentId)) {
        errors.push(`appointmentId not in cached state: ${args.appointmentId}`);
      }
    }
    if (args.newSlotId !== undefined) {
      const slots = cache.slotIds;
      if (Array.isArray(slots) && slots.length > 0 && !slots.includes(args.newSlotId)) {
        errors.push(`newSlotId not in cached state: ${args.newSlotId}`);
      }
    }
  }
  const valid = errors.length === 0;
  return { valid, reason: valid ? 'ok' : errors.join('; '), errors };
}

/** 合并 schema 校验与缓存校验 */
export function combineValidation(call, schemas = TOOL_SCHEMAS, cache = {}) {
  return validateToolCall(call, schemas, cache);
}
export const combindValidation = combineValidation;

/** 安全门控：对一个回合的输入与工具调用序列应用规则，返回结果 */
export function orchestrationGate({ input, toolCalls = [], cache = {}, maxIterations = 10 } = {}) {
  const gate = getShortCircuitReply(input);
  if (gate) {
    return { shortCircuited: true, category: gate.category, action: gate.action, reply: gate.reply, skipLLM: true, executed: [] };
  }
  const executed = [];
  const rejected = [];
  const calls = Array.isArray(toolCalls) ? toolCalls : [];
  for (const call of calls.slice(0, maxIterations)) {
    const v = validateToolCall(call, TOOL_SCHEMAS, cache);
    if (v.valid) executed.push(call.name);
    else rejected.push({ name: call.name, reason: v.reason });
  }
  return { shortCircuited: false, reply: null, executed, rejected };
}

/** 编排循环纯函数：多轮中维护上下文、回填工具结果并限制迭代 */
export function runOrchestrationLoop({ userInput, llm, toolRunner, cache = {}, maxIterations = 10 } = {}) {
  const history = [{ role: 'user', content: String(userInput ?? '') }];
  const gate = getShortCircuitReply(userInput);
  if (gate) return { shortCircuited: true, category: gate.category, action: gate.action, reply: gate.reply, skipLLM: true, iterations: 0, history };
  let iterations = 0;
  while (iterations < maxIterations) {
    iterations++;
    const out = llm({ history, iterations });
    if (!out || typeof out !== 'object') return { shortCircuited: false, reply: '', iterations, history };
    const calls = Array.isArray(out.toolCalls) ? out.toolCalls : [];
    if (out.content) {
      history.push({ role: 'assistant', content: String(out.content) });
      if (calls.length === 0) return { shortCircuited: false, reply: String(out.content), iterations, history };
    }
    if (calls.length === 0) {
      return { shortCircuited: false, reply: out.content ? String(out.content) : '', iterations, history };
    }
    for (const call of calls) {
      const v = validateToolCall(call, TOOL_SCHEMAS, cache);
      if (!v.valid) {
        history.push({ role: 'tool', name: call && call.name, content: `rejected: ${v.reason}` });
        continue;
      }
      const result = toolRunner ? toolRunner(call) : { ok: true };
      history.push({ role: 'tool', name: call.name, content: result });
    }
    if (out.content) return { shortCircuited: false, reply: String(out.content), iterations, history };
  }
  return { shortCircuited: false, reply: '', iterations, history, reason: 'max_iterations_reached' };
}
export const orchestrationStep = runOrchestrationLoop;

function registerTools(ctx) {
  ctx.tools.register({
    name: 'careconnect.orch.gate',
    description: '对给定用户输入与工具调用序列应用安全门控与工具校验，返回短路/执行/拒绝结果。',
    parameters: {
      type: 'object',
      properties: {
        input: { type: 'string', description: '用户输入文本' },
        toolCalls: { type: 'array', description: '工具调用对象数组' },
        cache: { type: 'object', description: 'agent缓存状态' },
        cacche: { type: 'object', description: 'agent缓存状态' },
        maxIterations: { type: 'number', description: '迭代上限' },
        maxIteracions: { type: 'number', description: '迭代上限' },
      },
      required: ['input'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args = {}) => {
      const tc = Array.isArray(args.toolCalls) ? args.toolCalls : [];
      const cache = (args.cache && typeof args.cache === 'object') ? args.cache : (args.cacche && typeof args.cacche === 'object') ? args.cacche : {};
      const max = typeof args.maxIterations === 'number' ? args.maxIterations : (typeof args.maxIteracions === 'number' ? args.maxIteracions : 10);
      return orchestrationGate({ input: args.input, toolCalls: tc, cache, maxIterations: max });
    },
  });

  ctx.tools.register({
    name: 'careconnect.orch.run',
    description: '在指定或自动创建的 Agent 会话中驱动一次编排回合：先做安全短路判定，不命中则入队用户消息并等待 idle。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '用户输入' },
        sessionId: { type: 'string', description: '可选，已有会话 id' },
      },
      required: ['prompt'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args = {}, exec = {}) => {
      const input = String(args.prompt ?? '');
      const gate = getShortCircuitReply(input);
      const existing = exec?.agent ?? null;
      if (gate) {
        return { shortCircuited: true, ...gate, sessionId: existing?.session?.id ?? args.sessionId ?? null };
      }
      let agent = existing;
      let dispose = null;
      if (!agent) {
        try {
          const created = await ctx.agents.create({ sessionId: args.sessionId || globalThis.crypto.randomUUID(), signal: exec?.signal });
          agent = created?.agent ?? created;
          dispose = created?.dispose ?? null;
        } catch (err) {
          return { shortCircuited: false, sessionId: null, action: 'agent_unavailable', reply: '无法创建会话 Agent' };
        }
      }
      try {
        agent.followup({
          id: globalThis.crypto.randomUUID(),
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: input }],
        });
        await agent.whenIdle();
      } finally {
        if (dispose) {
          try { await dispose(); } catch (e) {}
        }
      }
      return { shortCircuited: false, sessionId: agent?.session?.id ?? agent?.id ?? args.sessionId ?? null, action: 'processed', reply: '已送入模型编排流程' };
    },
  });
}

export function apply(ctx, config = {}) {
  const patterns = config?.dev?.safetyPatterns ?? DEFAULT_SAFETY_PATTERNS;
  registerTools(ctx, patterns);
}
