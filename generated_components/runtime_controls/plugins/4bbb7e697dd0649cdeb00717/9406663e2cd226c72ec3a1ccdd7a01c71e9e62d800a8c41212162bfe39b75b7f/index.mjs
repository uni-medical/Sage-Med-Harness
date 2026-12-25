// LOCKED: false
export const name = 'med-overlap-symptom-differential-prompt';
export const inject = ['systemPrompt', 'tools'];

export const OVERLAP_EVENT_TYPE = 'medOverlapSymptom/signal';
export const UNSCOPED_KEY = 'medOverlapSymptom:unscoped';
export const DIFFERENTIAL_INSTRUCTION = '【medOverlapSymptom 鉴别评估】检测到重叠症状信号：当前症状匹配可能对应多个候选类别。请在后续分析中考虑鉴别评估，系统评估其他可能的候选类别，不要仅沿单一匹配结果推进。';

const TOOL_NAME = 'med-overlap-symptom-signal';

function nonEmptyString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function scopeKeyFromSession(session) {
  return nonEmptyString(session?.id) ?? nonEmptyString(session?.sessionId) ?? UNSCOPED_KEY;
}

export function scopeKeyFromAssembly(context) {
  return nonEmptyString(context?.sessionId)
    ?? nonEmptyString(context?.session)
    ?? nonEmptyString(context?.session?.id)
    ?? nonEmptyString(context?.session?.sessionId)
    ?? nonEmptyString(context?.agent?.session)
    ?? nonEmptyString(context?.agent?.session?.id)
    ?? nonEmptyString(context?.agent?.session?.sessionId)
    ?? nonEmptyString(context?.agent?.sessionId)
    ?? UNSCOPED_KEY;
}

export function parseOverlapSignal(event) {
  if (!event || typeof event !== 'object' || event.type !== OVERLAP_EVENT_TYPE) return null;
  const payload = event.data && typeof event.data === 'object' ? event.data : event.payload;
  if (!payload || typeof payload !== 'object' || typeof payload.overlapping !== 'boolean') return null;
  return payload.overlapping;
}

export function setOverlapScope(scopes, scope, active) {
  if (active) scopes.add(scope);
  else scopes.delete(scope);
  return scopes.has(scope);
}

export function differentialPromptFor(scopes, scope) {
  return scopes.has(scope) ? DIFFERENTIAL_INSTRUCTION : '';
}

export function apply(ctx, config = {}) {
  const activeScopes = new Set();

  ctx.systemPrompt.section({
    name: 'medOverlapSymptom-differential-prompt',
    order: 80,
    text: (assembleCtx) => differentialPromptFor(activeScopes, scopeKeyFromAssembly(assembleCtx))
  });

  ctx.tools.register({
    name: TOOL_NAME,
    description: '提交或清除抽象的重叠症状合成信号；激活作用域后，后续系统提示动态追加通用鉴别评估指令。不解析临床记录，不预设候选类别或阈值。',
    parameters: {
      type: 'object',
      properties: {
        active: { type: 'boolean', description: 'true 表示出现重叠症状，false 表示清除该作用域信号' },
        sessionId: { type: 'string', description: '可选；当工具没有 agent 会话且未显式提供时用于指定抽象作用域' }
      },
      required: ['active']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: (args, exec) => {
      if (!args || typeof args !== 'object' || typeof args.active !== 'boolean') {
        throw new Error('med-overlap-symptom-signal: active 必须为 boolean');
      }
      if (args.sessionId !== undefined && (typeof args.sessionId !== 'string' || args.sessionId.trim().length === 0)) {
        throw new Error('med-overlap-symptom-signal: sessionId 必须为非空字符串');
      }
      const agentSessionId = nonEmptyString(exec?.agent?.session?.id) ?? nonEmptyString(exec?.agent?.session?.sessionId) ?? nonEmptyString(exec?.agent?.sessionId);
      const explicitId = args.sessionId === undefined ? null : nonEmptyString(args.sessionId);
      if (agentSessionId !== null && explicitId !== null && agentSessionId !== explicitId) {
        return { accepted: false, reason: 'sessionId 与当前 agent 会话不一致，拒绝跨会话干预' };
      }
      const scope = agentSessionId ?? explicitId ?? UNSCOPED_KEY;
      const active = setOverlapScope(activeScopes, scope, args.active);
      return { accepted: true, active };
    }
  });

  ctx.on('session/event', (session, event) => {
    const signal = parseOverlapSignal(event);
    if (signal === null) return;
    setOverlapScope(activeScopes, scopeKeyFromSession(session), signal);
  });

  ctx.effect(() => () => {
    activeScopes.clear();
  });
}
