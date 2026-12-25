// LOCKED: false
export const name = 'medCtxMemory';
export const inject = ['systemPrompt', 'tools'];

const ROLES = ['planner', 'researcher', 'coder', 'reporter'];
const DEFAULT_BUDGIT = 2000;
const DEFAULT_PREVIW = 80;
const PROTECTED = new Set(['instruction', 'step', 'clarification', 'skill', 'evidence']);

/**
 * @param {any} value
 * @returns {{ok: boolean, value?: any, error?: string}}
 */
export function parseMaybeJson(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { return { ok: true, value: JSON.parse(trimmed) }; } catch { return { ok: false, error: 'invalid json string' }; }
    }
  }
  if (value !== null && typeof value === 'object') return { ok: true, value };
  return { ok: false, error: 'expected object or json string' };
}

/**
 * @param {string} value
 * @param {number} max
 * @returns {string}
 */
export function truncate(value, max) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max)) + '…';
}

/**
 * 选出一个 agent 表达面向序列化文本的短预览与稳定标识。
 * @param {string} outputId
 * @param {string} content
 * @param {number} maxPreview
 * @returns {{id: string, preview: string, length: number}}
 */
export function makeToolPreview(outputId, content, maxPreview = DEFAULT_PREVIW) {
  const text = String(content ?? '');
  return { id: outputId, preview: truncate(text, maxPreview), length: text.length };
}

/**
 * 校验某条交接件/结果能否作为当前步骤的合法证据。
 * @param {{agent?: string, stepId?: string, planGeneration?: number}} item
 * @param {{agent?: string, stepId?: string, planGeneration?: number}} expect
 * @returns {{ok: boolean, reason: string}}
 */
export function validateEvidence(item, expect = {}) {
  if (!item || typeof item !== 'object') return { ok: false, reason: 'no item' };
  if (!item.agent || item.agent !== expect.agent) return { ok: false, reason: 'agent mismatch' };
  if (!item.stepId || item.stepId !== expect.stepId) return { ok: false, reason: 'step mismatch' };
  if (item.planGeneration === undefined || item.planGeneration !== expect.planGeneration) return { ok: false, reason: 'plan generation mismatch' };
  return { ok: true, reason: 'ok' };
}

/**
 * 校验一条事实能否写入持久会话记忆：只有已完成运行、带证据、计划/步骤/代理匹配才可写。
 * @param {{runCompleted?: boolean, evidence?: string, agent?: string, stepId?: string, planGeneration?: number}} fact
 * @param {{agent?: string, stepId?: string, planGeneration?: number}} expect
 * @returns {{ok: boolean, reason: string}}
 */
export function validateMemoryFact(fact, expect) {
  if (!fact || typeof fact !== 'object') return { ok: false, reason: 'no fact' };
  if (fact.runCompleted !== true) return { ok: false, reason: 'run not completed' };
  if (typeof fact.evidence !== 'string' || fact.evidence.trim() === '') return { ok: false, reason: 'missing evidence' };
  const ev = validateEvidence(fact, expect);
  if (!ev.ok) return { ok: false, reason: 'evidence provenance: ' + ev.reason };
  return { ok: true, reason: 'ok' };
}

/**
 * 按角色与当前步骤/计划版本筛选交接件、产物和记忆。
 * @param {Array<any>} handoffs
 * @param {Array<any>} artifacts
 * @param {Array<any>} memories
 * @param {{role: string, stepId?: string, planGeneration?: number, expectedAgent?: string}} context
 * @returns {{handoffs: Array<any>, artifacts: Array<any>, memories: Array<any>}}
 */
export function selectRoleContext(handoffs, artifacts, memories, context) {
  const stepId = context?.stepId;
  const planGeneration = context?.planGeneration;
  const chosen = [];
  for (const h of handoffs ?? []) {
    if (!h || h.stepId !== stepId) continue;
    if (planGeneration !== undefined && h.planGeneration !== planGeneration) continue;
    if (context?.expectedAgent && h.agent && h.agent !== context.expectedAgent) continue;
    chosen.push(h);
  }
  const art = [];
  for (const a of artifacts ?? []) {
    if (!a) continue;
    if (planGeneration !== undefined && a.planGeneration !== undefined && a.planGeneration !== planGeneration) continue;
    if (a.stepId && stepId && a.stepId !== stepId) continue;
    art.push(a);
  }
  const mem = [];
  for (const m of memories ?? []) {
    if (!m) continue;
    if (planGeneration !== undefined && m.planGeneration !== undefined && m.planGeneration !== planGeneration) continue;
    if (context?.expectedAgent && m.agent && m.agent !== context.expectedAgent) continue;
    mem.push(m);
  }
  return { handoffs: chosen, artifacts: art, memories: mem };
}

/**
 * 计算一个上下文条目的价值，受保护条目不参与移除，优先移除可恢复材料。
 * @param {any} item
 * @returns {number}
 */
function itemValue(item) {
  if (!item || typeof item !== 'object') return 0;
  if (PROTECTED.has(String(item.kind ?? ''))) return Number.MAX_VALUE;
  if (item.recoverable === true) return 0.2;
  if (item.kind === 'summary') return 0.4;
  return 1;
}

/**
 * 预算内注入：超出预算时按价值从低到高省略/压缩，受保护与新证据保留；必要时生成结构摘要。
 * 低价值内容先被缩短到可用预算的份额，仍超预算才整条省略；可另行恢复的材料优先移除。
 * @param {Array<{id: string, kind: string, text: string, recoverable?: boolean}>} items
 * @param {number} budget
 * @returns {{items: Array<any>, omitted: Array<string>, summary?: string, used: number}}
 */
export function fitContextBudget(items, budget = DEFAULT_BUDGIT) {
  const list = items ?? [];
  const lenOf = (it) => String(it.text ?? '').length;
  const total = list.reduce((s, i) => s + lenOf(i), 0);
  if (total <= budget) return { items: list.slice(), omitted: [], used: total };
  const kept = list.map((it) => ({ id: it.id, kind: it.kind, recoverable: it.recoverable, text: String(it.text ?? '') }));
  const order = kept.map((it, idx) => ({ it, idx, val: itemValue(it) }))
    .sort((a, b) => a.val - b.val || b.idx - a.idx);
  let used = total;
  const omitted = [];
  const shortenShare = Math.max(1, Math.floor(budget / 4));
  for (const o of order) {
    if (used <= budget) break;
    const text = o.it.text;
    if (PROTECTED.has(String(o.it.kind ?? ''))) continue;
    if (o.it.recoverable === true) {
      omitted.push(o.it.id);
      used -= text.length;
      o.it.text = '';
      continue;
    }
    if (text.length > shortenShare) {
      const nextLen = Math.min(text.length - 1, shortenShare);
      o.it.text = text.slice(0, nextLen) + '…';
      used -= text.length - nextLen - 1;
    }
  }
  const resultItems = [];
  for (const it of kept) {
    if (it.text === '' && omitted.includes(it.id)) continue;
    resultItems.push(it);
  }
  const result = { items: resultItems, omitted, used };
  if (resultItems.length === 0 || used > budget) {
    const protectedIds = resultItems.filter(i => PROTECTED.has(String(i.kind ?? ''))).map(i => i.id);
    const droppedOthers = omitted.slice();
    if (protectedIds.length > 0 || droppedOthers.length > 0) {
      result.summary = 'summary(' + [...protectedIds, ...droppedOthers].join(',') + ')';
    }
  }
  return result;
}

/**
 * 组装一个角色视图文本。
 * @param {any} state
 * @param {string} role
 * @returns {{text: string, used: number, omitted: Array<string>}}
 */
export function assembleRoleView(state, role) {
  const ctx = state.ctx;
  if (!ctx) return { text: '', used: 0, omitted: [] };
  const selected = selectRoleContext(ctx.handoffs, ctx.artifacts, state.memories, {
    role,
    stepId: ctx.stepId,
    planGeneration: ctx.planGeneration,
    expectedAgent: ctx.expectedAgent,
  });
  const items = [];
  if (ctx.instruction) items.push({ id: 'instruction', kind: 'instruction', text: 'INSTRUCTION: ' + ctx.instruction });
  if (ctx.stepId) items.push({ id: 'step', kind: 'step', text: 'STEP: ' + ctx.stepId });
  if (ctx.clarirification) items.push({ id: 'clarification', kind: 'clarification', text: 'CLARIFICATION: ' + ctx.clarirification });
  if (ctx.skillGuidance) items.push({ id: 'skill', kind: 'skill', text: 'SKILL: ' + ctx.skillGuidance });
  for (const h of selected.handoffs) {
    items.push({ id: h.id ?? ('handoff-' + h.stepId), kind: 'evidence', recoverable: false, text: 'EVIDENCE: ' + JSON.stringify({ id: h.id, agent: h.agent, stepId: h.stepId, summary: h.summary }) });
  }
  for (const a of selected.artifacts) {
    items.push({ id: a.id ?? 'art', kind: 'artifact', recoverable: true, text: 'ARTIFACT: ' + JSON.stringify({ id: a.id, preview: truncate(a.preview ?? a.text ?? '', DEFAULT_PREVIW) }) });
  }
  for (const m of selected.memories) {
    items.push({ id: m.id ?? 'mem', kind: 'evidence', recoverable: false, text: 'MEMORY: ' + JSON.stringify({ text: truncate(m.text ?? '', DEFAULT_PREVIW), planGeneration: m.planGeneration }) });
  }
  const fit = fitContextBudget(items, state.budget);
  const lines = fit.items.map(i => i.text);
  if (fit.summary) lines.push(fit.summary);
  return { text: lines.join('\n'), used: fit.used, omitted: fit.omitted };
}

export function apply(ctx, config = {}) {
  const states = new Map();
  const outputs = new Map();

  function stateFor(sessionId) {
    const sid = sessionId || '__default__';
    if (!states.has(sid)) {
      states.set(sid, {
        ctx: { sessionId: sid, handoffs: [], artifacts: [], stepId: null, planGeneration: 0, instruction: '', clarirification: '', skillGuidance: '' },
        memories: [],
        budget: Number(config?.budget ?? DEFAULT_BUDGIT),
      });
    }
    return states.get(sid);
  }

  for (const role of ROLES) {
    const rolesName = 'llmCtxMemory-view-' + role;
    ctx.systemPrompt.context({
      name: rolesName,
      order: 40,
      text: (assembleCtx) => {
        const sid = assembleCtx?.sessionId ?? assembleCtx?.session?.id ?? '__default__';
        const state = states.get(sid);
        if (!state) return '';
        return assembleRoleView(state, role).text;
      },
    });
  }

  ctx.tools.register({
    name: 'llmCtxMemory_prompt',
    description: '更新当前会话的上下文（步骤、计划版本、交接件、产物索引）',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        stepId: { type: 'string' },
        planGeneration: { type: 'number' },
        instruction: { type: 'string' },
        clarirification: { type: 'string' },
        skillGuidance: { type: 'string' },
        expectedAgent: { type: 'string' },
        handoffs: { type: 'array', items: { type: 'object' } },
        artifacts: { type: 'array', items: { type: 'object' } },
        budget: { type: 'number' },
      },
      required: ['sessionId'],
    },
    output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args) => {
      const state = stateFor(args.sessionId);
      if (typeof args.stepId === 'string') state.ctx.stepId = args.stepId;
      if (typeof args.planGeneration === 'number') state.ctx.planGeneration = args.planGeneration;
      if (typeof args.instruction === 'string') state.ctx.instruction = args.instruction;
      if (typeof args.clarirification === 'string') state.ctx.clarirification = args.clarirification;
      if (typeof args.skillGuidance === 'string') state.ctx.skillGuidance = args.skillGuidance;
      if (typeof args.expectedAgent === 'string') state.ctx.expectedAgent = args.expectedAgent;
      if (Array.isArray(args.handoffs)) state.ctx.handoffs = args.handoffs.slice();
      if (Array.isArray(args.artifacts)) state.ctx.artifacts = args.artifacts.slice();
      if (typeof args.budget === 'number') state.budget = args.budget;
      const views = {};
      for (const r of ROLES) views[r] = assembleRoleView(state, r);
      return { ok: true, stepId: state.ctx.stepId, planGeneration: state.ctx.planGeneration, views };
    },
  });

  ctx.tools.register({
    name: 'llmCtxMemory_memory',
    description: '为已完成运行写入带证据的长期事实，或按标识取回大工具输出',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        mode: { type: 'string' },
        fact: { type: 'object' },
        expect: { type: 'object' },
        outputId: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['sessionId', 'mode'],
    },
    output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args) => {
      const state = stateFor(args.sessionId);
      if (args.mode === 'store-output') {
        const key = state.ctx.sessionId + ':' + (args.outputId || globalThis.crypto.randomUUID());
        const preview = makeToolPreview(args.outputId || key, args.content ?? '', DEFAULT_PREVIW);
        outputs.set(key, String(args.content ?? ''));
        return { ok: true, outputId: args.outputId || key, preview };
      }
      if (args.mode === 'retrieve') {
        const key = state.ctx.sessionId + ':' + args.outputId;
        if (!outputs.has(key)) return { ok: false, reason: 'unknown output id' };
        return { ok: true, outputId: args.outputId, content: outputs.get(key) };
      }
      if (args.mode === 'write-fact') {
        const check = validateMemoryFact(args.fact, args.expect ?? args.expect ?? {});
        if (!check.ok) return { ok: false, reason: check.reason };
        const entry = { id: args.fact.id || globalThis.crypto.randomUUID(), text: args.fact.text ?? '', evidence: args.fact.evidence, agent: args.fact.agent, stepId: args.fact.stepId, planGeneration: args.fact.planGeneration };
        state.memories.push(entry);
        return { ok: true, id: entry.id };
      }
      return { ok: false, reason: 'unknown mode' };
    },
  });

  ctx.effect(() => () => {
    states.clear();
    outputs.clear();
  });
}
