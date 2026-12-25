// LOCKED: false
export const name = 'conversation-context-routing';
export const inject = ['tools', 'systemPrompt'];

const DEFAULT_CONFIG = { promptOrder: 450, maxHistory: 6 };

/** @type {Map<string, Array<{role:string,text:string}>>} */
const historyBySession = new Map();

function sessionKey(exec) {
  const sid = exec?.agent?.session?.id ?? exec?.agent?.sessionId ?? 'default';
  return String(sid);
}

function getHistory(exec) {
  const key = sessionKey(exec);
  if (!historyBySession.has(key)) historyBySession.set(key, []);
  return historyBySession.get(key);
}

/**
 * Pure classification function. No kotlin-like complexity, just the documented criteria:
 * - Clarification if the text asks to help understand prior answer or references previous turn.
 * - Otherwise a new knowledge question.
 * @param {string} question
 * @returns {{kind:'clarification'|'new_knowledge_question', reason:string}}
 */
export function classifyQuestion(question) {
  const q = String(question ?? '').toLowerCase();
  const clarMarkers = [
    'help me understand',
    'explain',
    'what do you mean',
    'clarify',
    'clarification',
    'previous answer',
    'your last answer',
    '上一条',
    '刚才的回答',
    '澄清',
    '解释一下',
    'can you clarify',
  ];
  for (const marker of clarMarkers) {
    if (q.includes(marker)) return { kind: 'clarification', reason: `matched:${marker}` };
  }
  if (/\b(your|the|that|previous|last)\s+(answer|response|reply|question)\b/.test(q)) {
    return { kind: 'clarification', reason: 'reference-previous-answer' };
  }
  if (/(it|this|that)\s+(means|mean|is)\b/.test(q) && q.length < 120) {
    return { kind: 'clarification', reason: 'referred-pronoun' };
  }
  return { kind: 'new_knowledge_question', reason: 'no-clarification-markers' };
}

/**
 * Route a question given the conversation history, retrieving context for clarifications.
 * @param {string} question
 * @param {Array<{role:string,text:string}>} history
 * @returns {{queryClass:string, route:string, retrievedContext:string}}
 */
export function routeQuestion(question, history = []) {
  const classification = classifyQuestion(question);
  const toolHistory = Array.isArray(history) ? history : [];
  if (classification.kind === 'clarification') {
    const recent = toolHistory.slice(-6);
    const context = recent.map(h => `${h.role === 'assistant' ? 'Assistant' : 'User'}: ${h.text}`).join('\n');
    return {
      queryClass: 'help_me_understand',
      route: 'clarification',
      retrievedContext: context,
    };
  }
  return {
    queryClass: 'new_knowledge_question',
    route: 'validator',
    retrievedContext: '',
  };
}

function formatHistoryForPrompt(history) {
  const toolHistory = Array.isArray(history) ? history : [];
  if (toolHistory.length === 0) return '';
  const recent = toolHistory.slice(-6);
  const lines = recent.map(h => `- ${h.role === 'assistant' ? 'Assistant' : 'User'}: ${h.text}`);
  return [
    '## 会话历史上下文 (metabortRouting)',
    '以下为本会话最近问答。当用户提出“help me understand”类澄清追问时，请带着这些上下文回答，不要当作新知识问题重复查询。',
    ...lines,
  ].join('\n');
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(config ?? {}) };
  const promptOrder = Number.isFinite(cfg.promptOrder) ? cfg.promptOrder : DEFAULT_CONFIG.promptOrder;

  const recordState = (exec, role, text) => {
    const key = sessionKey(exec);
    const list = historyBySession.get(key) ?? [];
    list.push({ role, text: String(text).slice(0, 2000) });
    if (list.length > 24) list.splice(0, list.length - 24);
    historyBySession.set(key, list);
  };

  ctx.tools.register({
    name: 'metabot-routing-classify',
    description: '对用户问题做会话路由分类（新知识问题或澄清类追问），并取回相关会话历史上下文。',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '用户问题文本' },
        sessionId: { type: 'string', description: '可选会话标识' },
      },
      required: ['question'],
      additionalProperties: false,
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      if (args?.question === undefined || args?.question === null || typeof args.question !== 'string' || args.question.length === 0) {
        throw new Error('metabot-routing-classify: required parameter "question" must be a non-empty string');
      }
      const sid = args.sessionId ?? sessionKey(exec);
      const history = historyBySession.get(String(sid)) ?? [];
      const routed = routeQuestion(args.question, history);
      historyBySession.set(String(sid), (historyBySession.get(String(sid)) ?? []).concat([{ role: 'user', text: String(args.question).slice(0, 2000) }]).slice(-24));
      return {
        queryClass: routed.queryClass,
        route: routed.route,
        retrievedContext: routed.retrievedContext,
        sessionId: String(sid),
        historySize: history.length,
      };
    },
  });

  ctx.tools.register({
    name: 'metabot-routing-record',
    description: '把一次助手回答追加到会话历史，供后续追问取回上下文。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '助手回答文本' },
      },
      required: ['text'],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      recordState(exec, 'assistant', args.text);
      return { recorded: true, sessionId: sessionKey(exec), historySize: getHistory(exec).length };
    },
  });

  ctx.tools.register({
    name: 'metabot-routing-histor',
    description: '读取当前会话内保存的对话历史（teks JSON）。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '可选会话标识' },
      },
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sid = args.sessionId ?? sessionKey(exec);
      const list = historyBySession.get(String(sid)) ?? [];
      return { sessionId: String(sid), history: list.slice() };
    },
  });

  ctx.systemPrompt.section({
    name: 'metabotRouting-history',
    order: promptOrder,
    text: (assembleCtx) => {
      const sid = assembleCtx?.agent?.session?.id ?? assembleCtx?.sessionId ?? 'default';
      const history = historyBySession.get(String(sid)) ?? [];
      return formatHistoryForPrompt(history);
    },
  });
}
