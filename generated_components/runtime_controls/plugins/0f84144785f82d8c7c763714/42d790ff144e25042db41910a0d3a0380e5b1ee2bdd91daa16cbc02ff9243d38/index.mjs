// LOCKED: false
export const name = 'disagree-output-override-plugin';
export const inject = ['tools'];
export const TOOL_NAME = 'med-disagree-finalize';

const FIELD_LIST = ['d', 'y1', 'y2', 'r', 'b'];

function isPresent(value) {
  return value !== undefined && value !== null;
}

function sessionKey(session) {
  if (typeof session === 'string') return session.length > 0 ? session : null;
  if (typeof session === 'number') return String(session);
  const id = session?.id ?? session?.sessionId;
  if (typeof id === 'string') return id.length > 0 ? id : null;
  if (typeof id === 'number') return String(id);
  return null;
}

export function resolveDisagreeOverride(input, options = {}) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const disabled = options?.disabled === true;
  const hasY1 = isPresent(source.y1);
  if (disabled) {
    if (!hasY1) return { gap: '插件停用但缺少上游 y1，无法保持原输出' };
    return { finalDiagnosis: source.y1 };
  }
  const d = source.d;
  if (d === 'agree') {
    if (!hasY1) return { gap: 'd=agree 但缺少上游 y1' };
    return { finalDiagnosis: source.y1 };
  }
  if (d === 'disagree') {
    const missing = [];
    if (!isPresent(source.y2)) missing.push('y2');
    if (!isPresent(source.r)) missing.push('r');
    else if (typeof source.r !== 'string') missing.push('r（非文本）');
    if (missing.length > 0) {
      const reasons = [`d=disagree 但缺少或非法字段 ${missing.join('、')}，不执行切换`];
      if (!hasY1) reasons.push('缺少上游 y1');
      const out = { gap: reasons.join('；') };
      if (hasY1) out.finalDiagnosis = source.y1;
      return out;
    }
    const evidence = { reason: source.r };
    if (isPresent(source.b)) evidence.boundingBox = source.b;
    return { finalDiagnosis: source.y2, reviewableEvidence: evidence };
  }
  const reasons = [];
  if (!isPresent(d)) reasons.push('缺少上游裁决状态 d');
  else reasons.push(`未知裁决状态 d=${String(d)}`);
  if (!hasY1) reasons.push('缺少上游 y1');
  const out = { gap: `${reasons.join('；')}，不执行切换` };
  if (hasY1) out.finalDiagnosis = source.y1;
  return out;
}

export function extractAuditFields(content) {
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
        const fromBlock = extractAuditFields(block.text);
        if (fromBlock) return fromBlock;
      }
    }
    return null;
  }
  if (content && typeof content === 'object' && content.type === 'text' && typeof content.text === 'string') {
    return extractAuditFields(content.text);
  }
  let value = content;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch (_error) {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!isPresent(value.d)) return null;
  if (!isPresent(value.y1) && !isPresent(value.y2)) return null;
  const fields = {};
  for (const key of FIELD_LIST) {
    if (value[key] !== undefined) fields[key] = value[key];
  }
  return fields;
}

export function apply(ctx, config = {}) {
  const disabled = config?.disabled === true;
  const pendingFinalBySession = new Map();

  ctx.tools.register({
    name: TOOL_NAME,
    description: '根据上游审计裁决交付最终诊断：d=disagree 时输出 y2 与原样理由/病灶框，d=agree 或停用时保持 y1；缺字段或未知 d 保持 y1 并报告 gap。',
    parameters: {
      type: 'object',
      properties: {
        d: { type: 'string', description: '上游裁决状态：agree 或 disagree；其他值不切换并报告 gap。' },
        y1: { description: '上游首个候选诊断（可 JSON 序列化的结构），原样保留。' },
        y2: { description: '上游第二候选诊断（可 JSON 序列化的结构），原样保留。' },
        r: { type: 'string', description: 'd=disagree 时简明理由，文本。' },
        b: { description: '可选病灶框，原样保留；缺省时不出现。' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const argsIn = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
      const hasDirect = FIELD_LIST.some((key) => argsIn[key] !== undefined && argsIn[key] !== null);
      const key = sessionKey(exec?.agent?.session);
      if (hasDirect) {
        if (key) pendingFinalBySession.delete(key);
        return resolveDisagreeOverride(argsIn, { disabled });
      }
      if (!key) return { gap: '缺少上游审计字段，且无会话可读取已暂存的上游审计结果' };
      const prepared = pendingFinalBySession.get(key);
      if (!prepared) return { gap: '缺少上游审计字段（d、y1、y2、r、b），当前会话没有可用的上游审计结果' };
      pendingFinalBySession.delete(key);
      return prepared;
    }
  });

  ctx.on('session/event', (session, event) => {
    const key = sessionKey(session);
    if (!key) return;
    const type = event?.type ?? event?.kind;
    if (type === 'session/end' || type === 'session/close' || type === 'session/delete' || type === 'session/deleted') {
      pendingFinalBySession.delete(key);
      return;
    }
    if (type !== 'tool/result') return;
    const message = event?.data?.message;
    if (!message || message.isError === true) return;
    const stagedInput = extractAuditFields(message.content);
    if (!stagedInput) return;
    if (pendingFinalBySession.size >= 256 && !pendingFinalBySession.has(key)) {
      const first = pendingFinalBySession.keys().next();
      if (!first.done) pendingFinalBySession.delete(first.value);
    }
    pendingFinalBySession.set(key, resolveDisagreeOverride(stagedInput, { disabled }));
  });
}
