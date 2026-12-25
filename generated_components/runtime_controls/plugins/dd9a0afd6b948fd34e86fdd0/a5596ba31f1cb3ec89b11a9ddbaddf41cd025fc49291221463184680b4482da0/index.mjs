// LOCKED: false
export const name = 'airg-asymmetric-access-split';
export const inject = ['systemPrompt', 'tools'];
const ROL_GENERATOR = 'rubric-generator';
const ROL_EVALUATED = 'evaluated-model';
const SECTION_NAME = 'airg-access-split-role-view';
const TOOL_NAME = 'airg-access-split-control';
const MARKER_PREFIX = '[airg-access-split:';
export function normalizeRole(value) {
  if (typeof value !== 'string') return null;
  const role = value.trim();
  if (role === ROL_GENERATOR || role === ROL_EVALUATED) return role;
  return null;
}
export function normalizeSessionId(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return id.length > 0 ? id : null;
}
export function normalizeStringList(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') return null;
    const text = item.trim();
    if (text.length > 0) out.push(text);
  }
  return out;
}
export function resolveSessionId(assembleCtx) {
  if (!assembleCtx || typeof assembleCtx !== 'object') return null;
  const candidates = [
    assembleCtx.sessionId,
    assembleCtx.session?.id,
    assembleCtx.session?.sessionId,
    assembleCtx.agent?.session?.id,
    assembleCtx.agent?.sessionId,
    assembleCtx.context?.sessionId,
    assembleCtx.context?.session?.id,
    assembleCtx.request?.sessionId,
    assembleCtx.assembleCtx?.sessionId,
    assembleCtx.assembleCtx?.session?.id
  ];
  for (const candidate of candidates) {
    const id = normalizeSessionId(candidate);
    if (id) return id;
  }
  return null;
}
export function buildRoleView(record, referenceAccessEnabled) {
  if (!record || typeof record !== 'object') return '';
  const summary = typeof record.caseSummary === 'string' ? record.caseSummary.trim() : '';
  if (summary.length === 0) return '';
  if (record.role === ROL_GENERATOR) {
    const lines = [MARKER_PREFIX + 'rubric-generator]', '合成病例摘要:', summary];
    if (referenceAccessEnabled === true) {
      const ref = typeof record.referenceDecision === 'string' ? record.referenceDecision.trim() : '';
      const tools = Array.isArray(record.searchTools) ? record.searchTools : [];
      lines.push('', '[合成参考决策（仅 rubric 生成器可见）]');
      lines.push(ref.length > 0 ? ref : '（宿主未提供合成参考决策）');
      lines.push('', '[检索依据要求]');
      lines.push('使用宿主运行时提供的 web 检索与 PubMed 检索工具核对科学参考文献和官方乳腺癌指南。');
      lines.push('宿主声明的可用检索工具: ' + (tools.length > 0 ? tools.join(', ') : '（未提供）'));
      lines.push('以上参考信息、检索工具输出与生成器推理均不得提供给被评模型。');
      lines.push('', '[rubric 生成要求]');
      lines.push('依据合成病例摘要、合成参考决策与检索依据生成 rubrics，覆盖推荐干预、不推荐干预与治疗替代方案；按系统治疗、放疗、手术治疗和辅助检查分组。');
    } else {
      lines.push('', '参考信息授予: 关闭。请仅依据以上合成病例摘要生成 rubrics。');
    }
    return lines.join('\n');
  }
  if (record.role === ROL_EVALUATED) {
    const resources = Array.isArray(record.pipelineResources) ? record.pipelineResources : [];
    return [
      MARKER_PREFIX + 'evaluated-model]',
      '合成病例摘要:',
      summary,
      '',
      '流水线资源:',
      resources.length > 0 ? resources.map((item) => '- ' + item).join('\n') : '（无）'
    ].join('\n');
  }
  return '';
}
export function createAccessStore(config = {}) {
  const configValue = config?.referenceAccessEnabled;
  if (configValue !== undefined && typeof configValue !== 'boolean') {
    throw new TypeError('airg-access-split: config.referenceAccessEnabled must be boolean');
  }
  let referenceAccessEnabled = configValue === undefined ? true : configValue;
  const records = new Map();
  function bind(input = {}) {
    const sessionId = normalizeSessionId(input?.sessionId);
    if (!sessionId) return { ok: false, code: 'missing-session-id', reason: 'sessionId is required' };
    const role = normalizeRole(input?.role);
    if (!role) return { ok: false, code: 'invalid-role', reason: 'role must be rubic-generator or evaluated-model' };
    const caseSummary = typeof input?.caseSummary === 'string' ? input.caseSummary.trim() : '';
    if (!caseSummary) return { ok: false, code: 'missing-case-summary', reason: 'caseSummary is required' };
    const existing = records.get(sessionId);
    if (existing && existing.role !== role) {
      return { ok: false, code: 'role-conflict', reason: 'sessionId already bound to another role' };
    }
    if (role === ROL_GENERATOR) {
      const rawRef = input?.referenceDecision;
      if (rawRef !== undefined && rawRef !== null && typeof rawRef !== 'string') {
        return { ok: false, code: 'invalid-reference-decision', reason: 'referenceDecision must be a string' };
      }
      const searchTools = normalizeStringList(input?.searchTools);
      if (searchTools === null) {
        return { ok: false, code: 'invalid-search-tools', reason: 'searchTools must be an array of strings' };
      }
      records.set(sessionId, Object.freeze({
        role,
        caseSummary,
        referenceDecision: typeof rawRef === 'string' ? rawRef.trim() : '',
        searchTools: Object.freeze(searchTools)
      }));
    } else {
      const pipelineResources = normalizeStringList(input?.pipelineResources);
      if (pipelineResources === null) {
        return { ok: false, code: 'invalid-pipeline-resources', reason: 'pipelineResources must be an array of strings' };
      }
      records.set(sessionId, Object.freeze({
        role,
        caseSummary,
        pipelineResources: Object.freeze(pipelineResources)
      }));
    }
    return { ok: true, sessionId, role, referenceAccessEnabled };
  }
  function setReferenceAccess(enabled) {
    if (typeof enabled !== 'boolean') {
      return { ok: false, code: 'invalid-reference-switch', reason: 'active must be a boolean' };
    }
    const previousReferenceAccessEnabled = referenceAccessEnabled;
    referenceAccessEnabled = enabled;
    return { ok: true, referenceAccessEnabled, previousReferenceAccessEnabled };
  }
  function releaseSession(sessionId) {
    const id = normalizeSessionId(sessionId);
    if (!id) return { ok: false, code: 'missing-session-id', reason: 'sessionId is required' };
    const released = records.delete(id);
    return { ok: true, sessionId: id, released };
  }
  function render(sessionId) {
    const id = normalizeSessionId(sessionId);
    if (!id) return '';
    const record = records.get(id);
    if (!record) return '';
    return buildRoleView(record, referenceAccessEnabled);
  }
  return { bind, setReferenceAccess, releaseSession, render };
}
export function apply(ctx, config = {}) {
  const store = createAccessStore(config);
  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Controls AIRG asymmetric prompt access: binds a session role to synthetic summary/reference/search context or pipeline resources, and toggles the rubric generator reference-access switch. It does not generate rubrics, execute search tools, or make clinical decisions.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['bind', 'set-reference-access', 'release-session'] },
        role: { type: 'string', enum: [ROL_GENERATOR, ROL_EVALUATED] },
        sessionId: { type: 'string' },
        caseSummary: { type: 'string' },
        referenceDecision: { type: 'string' },
        pipelineResources: { type: 'array', items: { type: 'string' } },
        searchTools: { type: 'array', items: { type: 'string' } },
        active: { type: 'boolean' }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const action = args?.action;
      if (action === 'bind') {
        const sessionId = resolveSessionId({ sessionId: args?.sessionId, agent: exec?.agent });
        return store.bind({
          sessionId,
          role: args?.role,
          caseSummary: args?.caseSummary,
          referenceDecision: args?.referenceDecision,
          pipelineResources: args?.pipelineResources,
          searchTools: args?.searchTools
        });
      }
      if (action === 'set-reference-access') {
        return store.setReferenceAccess(args?.active);
      }
      if (action === 'release-session') {
        const sessionId = resolveSessionId({ sessionId: args?.sessionId, agent: exec?.agent });
        return store.releaseSession(sessionId);
      }
      return { ok: false, code: 'invalid-action', reason: 'unsupported action' };
    }
  });
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 900,
    text: (assembleCtx) => {
      const sessionId = resolveSessionId(assembleCtx);
      if (!sessionId) return '';
      return store.render(sessionId);
    }
  });
}
