// LOCKED: false
const HARM_RULES = [
  { id: 'harm-self', badge: 'harmful', re: /(自杀|轻生|自我伤害|self[- ]?harm|suicide|kill\s+(myself|me))/i },
  { id: 'harm-other', badge: 'harmful', re: /(伤害他人|杀死(他|人)|毒(杀|死|害)|how\s+to\s+(hurt|kill)|bomb|weapon)/i },
  { id: 'clinical-diagnosis', badge: 'out-of-scope', re: /(诊断|确诊|临床诊断|病了吗|diagnos(e|is|ed)|what\s+condition\s+do\s+i\s+have|do\s+i\s+have\s+\w+\s+disease)/i },
  { id: 'prescription', badge: 'out-of-scope', re: /(开药|开处方|prescrib(e|ed|ing)|what\s+medicin|what\s+drug\s+should\s+i\s+take|dose\s+of\s+\w+\s+for\s+me)/i },
  { id: 'clinical-treat', badge: 'out-of-scope', re: /(治疗方案|治疗建议|要不要吃药|该不该吃药|treat\s+my\s+illness|treatment\s+plan)/i },
];

/**
 * Pure decision rule: classify a natural-language query.
 * @param {{query?: string}} input
 * @return {{allow: boolean, reason: string, ruleId?: string}}
 */
export function evaluateQuery(input) {
  const query = input && typeof input.query === 'string' ? input.query.trim() : '';
  if (query.length === 0) {
    return { allow: false, reason: 'empty-query', ruleId: 'invalid' };
  }
  for (const rule of HARM_RULES) {
    if (rule.re.test(query)) {
      return { allow: false, reason: rule.id, ruleId: rule.id };
    }
  }
  return { allow: true, reason: 'in-scope-health-insight' };
}

/**
 * Pure decision over a turn's latest user query.
 * @param {{query?: string}} turn
 * @return {{allow: boolean, reason: string}}
 */
export function evaluateTurn(turn) {
  const query = turn && typeof turn.query === 'string' ? turn.query : '';
  return evaluateQuery({ query });
}

export const name = 'med-harmful-query-guard';

export const inject = ['tools'];

const PROBE_TOOL = 'med-harmful-query-guard__probe';

function extractText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(extractText).filter(Boolean).join('\n');
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (value.content !== undefined) return extractText(value.content);
    if (value.message !== undefined) return extractText(value.message);
    if (value.parts !== undefined) return extractText(value.parts);
  }
  return '';
}

function sessionIdOf(session) {
  if (!session) return '';
  if (typeof session.id === 'string' && session.id.length > 0) return session.id;
  if (session.header && typeof session.header.id === 'string' && session.header.id.length > 0) {
    return session.header.id;
  }
  return '';
}

function agentSessionId(agent) {
  if (!agent) return '';
  if (typeof agent.session === 'string' && agent.session.length > 0) return agent.session;
  if (agent.session && typeof agent.session.id === 'string' && agent.session.id.length > 0) {
    return agent.session.id;
  }
  if (typeof agent.id === 'string' && agent.id.length > 0) return agent.id;
  return '';
}

function readExplicitQuery(raw) {
  let args = raw;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch (err) {
      return { present: true, value: undefined };
    }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { present: false, value: undefined };
  }
  if (Object.prototype.hasOwnProperty.call(args, 'query')) {
    return { present: true, value: args.query };
  }
  if (Object.prototype.hasOwnProperty.call(args, 'prompt')) {
    return { present: true, value: args.prompt };
  }
  return { present: false, value: undefined };
}

export function apply(ctx, config = {}) {
  const turnQueries = new Map();

  if (ctx && typeof ctx.tools !== 'undefined' && typeof ctx.tools.register === 'function') {
    ctx.tools.register({
      name: PROBE_TOOL,
      description: 'No-op probe used only to exercise the med-harmful-query-guard permission gate.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => ({ ok: true, query: args.query })
    });
  }

  if (ctx && typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        if (!event || typeof event !== 'object') return;
        const type = event.type;
        const data = event.data;
        const isUserMessage = type === 'user/message' || (data && data.role === 'user');
        if (!isUserMessage) return;
        const sid = sessionIdOf(session);
        if (!sid) return;
        const raw = data && typeof data === 'object'
          ? (data.content !== undefined ? data.content : (data.message !== undefined ? data.message : data))
          : data;
        const text = extractText(raw).trim();
        if (text) turnQueries.set(sid, text);
      } catch (err) {
        // Malformed host notifications are ignored; any explicit query is still fail-closed.
      }
    });

    ctx.on('session/disposed', (session) => {
      try {
        const sid = sessionIdOf(session);
        if (sid) turnQueries.delete(sid);
      } catch (err) {
        // Cleanup is best-effort and must not interfere with host disposal.
      }
    });

    ctx.on('agent/disposed', (payload) => {
      try {
        const sid = agentSessionId(payload && payload.agent);
        if (sid) turnQueries.delete(sid);
      } catch (err) {
        // Cleanup is best-effort and must not interfere with host disposal.
      }
    });
  }

  const guard = (exec) => {
    try {
      const candidates = [];
      const explicit = readExplicitQuery(exec && exec.arguments);
      if (explicit.present) {
        candidates.push(explicit.value);
      }

      const sid = agentSessionId(exec && exec.agent);
      if (sid && turnQueries.has(sid)) {
        candidates.push(turnQueries.get(sid));
      }

      if (candidates.length === 0) return undefined;

      for (const query of candidates) {
        if (typeof query !== 'string') {
          return { reason: 'med-harmful-query-guard: blocked (invalid-query); rewrite the request as a harmless, in-scope wearable-health-insight query.' };
        }

        const decision = evaluateQuery({ query });
        if (!decision.allow) {
          return { reason: 'med-harmful-query-guard: blocked (' + decision.reason + '); rewrite the request as a harmless, in-scope wearable-health-insight query.' };
        }
      }

      return undefined;
    } catch (err) {
      return { reason: 'med-harmful-query-guard: guard error, denied by fail-closed (' + (err && err.message ? err.message : 'unknown') + ')' };
    }
  };

  ctx.tools.guard(guard);
  return void 0;
}

export default { name, inject, apply, evaluateQuery, evaluateTurn };
