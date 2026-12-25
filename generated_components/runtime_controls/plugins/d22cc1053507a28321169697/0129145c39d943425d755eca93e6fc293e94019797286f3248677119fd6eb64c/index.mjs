// LOCKED: false
export const name = 'reviewer-verdict-gate';
export const inject = ['agents', 'tools'];

export function parseVerdict(value) {
  if (typeof value !== 'string') return null;
  const match = /^(?:Reflect\[(right|wrong)\]|(right|wrong))$/i.exec(value.trim());
  if (!match) return null;
  return (match[1] || match[2]).toLowerCase();
}

export function gateDecision(verdict, enabled = true) {
  const kind = parseVerdict(verdict);
  if (!kind) {
    return { accepted: false, kind: null, action: 'continue', stopRequested: false, gated: false, rejected: 'invalid-verdict' };
  }
  if (!enabled) {
    return { accepted: true, kind, action: 'continue', stopRequested: false, gated: false, rejected: null };
  }
  return {
    accepted: true,
    kind,
    action: kind === 'right' ? 'stop' : 'continue',
    stopRequested: false,
    gated: true,
    rejected: null
  };
}

export function extractVerdict(event, eventType = 'review/verdict') {
  if (!event || typeof event !== 'object') return null;
  const sources = [event, event.data, event.payload];
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    for (const key of ['verdict', 'reflect', 'reflection', 'result']) {
      const token = source[key];
      if (typeof token === 'string' && parseVerdict(token)) return token.trim();
    }
  }
  if (eventType && event.type === eventType) {
    for (const source of sources) {
      if (!source || typeof source !== 'object') continue;
      for (const key of ['content', 'text', 'answer']) {
        const value = source[key];
        if (typeof value === 'string' && parseVerdict(value)) return value.trim();
        if (Array.isArray(value)) {
          for (const part of value) {
            if (part && typeof part === 'object' && typeof part.text === 'string' && parseVerdict(part.text)) return part.text.trim();
          }
        }
      }
    }
  }
  return null;
}

export async function executeGate(agent, verdict, enabled = true) {
  const decision = gateDecision(verdict, enabled);
  if (decision.action !== 'stop') return decision;
  if (!agent || typeof agent.cancel !== 'function') {
    return { ...decision, stopRequested: false, stopError: 'no-active-agent' };
  }
  try {
    await agent.cancel();
    return { ...decision, stopRequested: true, stopError: null };
  } catch (error) {
    return { ...decision, stopRequested: false, stopError: error instanceof Error ? error.message : String(error) };
  }
}

export function apply(ctx, config = {}) {
  const eventType = config?.verdictEventType ?? 'review/verdict';
  const activeAgents = new Map();
  const disposers = [];

  const offAgent = ctx.on('agent/created', ({ agent }) => {
    const id = agent?.session?.id;
    if (typeof id === 'string' && id.length > 0) activeAgents.set(id, agent);
  }, { global: true });
  if (typeof offAgent === 'function') disposers.push(offAgent);

  const offEvent = ctx.on('session/event', (session, event) => {
    const sid = session?.id;
    if (typeof sid !== 'string' || sid.length === 0) return;
    const verdict = extractVerdict(event, eventType);
    if (!verdict) return;
    const agent = activeAgents.get(sid);
    if (!agent) return;
    void executeGate(agent, verdict, true).then((result) => {
      if (result.stopRequested) activeAgents.delete(sid);
    }).catch(() => {});
  }, { global: true });
  if (typeof offEvent === 'function') disposers.push(offEvent);

  ctx.effect(() => () => {
    for (const dispose of disposers) {
      try { dispose(); } catch {}
    }
    activeAgents.clear();
  });

  ctx.tools.register({
    name: 'reviewer-verdict-gate',
    description: '根据复核结论控制本次运行：Reflect[right] 终止当前运行并保留已有输出，Reflect[wrong] 继续运行。',
    parameters: {
      type: 'object',
      properties: {
        verdict: { type: 'string', enum: ['Reflect[right]', 'Reflect[wrong]', 'right', 'wrong'] },
        sessionId: { type: 'string' }
      },
      required: ['verdict']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sid = (typeof args.sessionId === 'string' && args.sessionId) || exec?.agent?.session?.id || undefined;
      const agent = exec?.agent ?? (sid ? activeAgents.get(sid) : undefined) ?? null;
      const result = await executeGate(agent, args.verdict, true);
      if (result.stopRequested && sid) activeAgents.delete(sid);
      return {
        accepted: result.accepted,
        kind: result.kind ?? null,
        action: result.action,
        stopRequested: result.stopRequested,
        gated: result.gated ?? false,
        sessionId: sid ?? null,
        reason: result.rejected ?? result.stopError ?? null
      };
    }
  });
}