// LOCKED: false
// LOCKED: false
/**
 * HetMedAgent 编排器扩展（orchestration 角色，不替换 AgentFactory）。
 *
 * 论文依据：HetMedAgent Algorithm 1（附录 D）。真实宿主入口是 `agent/pre-step`：
 * 每个真实 Agent 回合开始时，本插件从病例输入构造 L(C)/D(C)，用 φ 激活专家，
 * 为每个激活专家创建真实子 Agent 并行执行，收集真实模型输出，确定性装配证据，
 * 并把证据注入父 Agent 的模型请求。服务 API 同时保留调用方提供 runner 的形式，
 * 便于独立核验和嵌入式使用。
 *
 * 本任务改编与论文的差异：权重 softmax（Eq.7）与不确定性 U/θ 校准（Eq.10/12）
 * 不在本维度实现；专家置信度由调用方/子 Agent 结果提供，插件不做概率校准。
 */
import { randomUUID } from 'node:crypto';

export const name = 'hetmed-orchestrator';
export const inject = ['systemPrompt', 'agents'];

const PREFIX = 'hetmedOrchestrator';
const DEFAULT_MAX_HISTORY = 64;
const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_RETRIES = 1;
const MAX_HANDLED_TURNS = 512;

/**
 * 论文 L(C) 的默认注册表：没有 install 配置时也必须可用，否则 φ、派发和证据
 * 全部为空。`ecg-risk-specialist` 带显式任务绑定，用来验证 D(C) 维度。
 */
export const DEFAULT_SPECIALISTS = Object.freeze([
  Object.freeze({ id: 'ecg-specialist', modalities: Object.freeze(['ecg']), tasks: Object.freeze([]) }),
  Object.freeze({ id: 'ecg-risk-specialist', modalities: Object.freeze(['ecg']), tasks: Object.freeze(['risk-stratification']) }),
  Object.freeze({ id: 'echo-specialist', modalities: Object.freeze(['echo']), tasks: Object.freeze([]) }),
]);

/* ------------------------------------------------------------------ *
 * 纯逻辑：模态注册表与映射 φ
 * ------------------------------------------------------------------ */

/**
 * 规范化模态注册表 L(C)。
 * 输入形如 { echo: true, ecg: true, text: false } 或 ['echo','ecg']。
 * 返回按字母序排序的可用模态名数组。
 */
export function normalizeModalities(input) {
  if (input == null) return [];
  let names = [];
  if (Array.isArray(input)) {
    names = input.filter((x) => typeof x === 'string' && x.trim() !== '').map((x) => x.trim());
  } else if (typeof input === 'object') {
    for (const [k, v] of Object.entries(input)) {
      if (v === true) names.push(String(k).trim());
    }
  } else {
    throw new TypeError('modalities must be an array or object');
  }
  const seen = new Set();
  const out = [];
  for (const n of names) {
    const key = n.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  out.sort();
  return out;
}

/**
 * 规范化专家注册表。每个专家：{ id, modalities: string[], tasks?: string[] }
 * tasks 为空表示该专家对所有任务开放。
 */
export function normalizeSpecialists(list) {
  if (!Array.isArray(list)) throw new TypeError('specialists must be an array');
  const out = [];
  const ids = new Set();
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') throw new TypeError('specialist entry must be an object');
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id) throw new TypeError('specialist.id is required');
    if (ids.has(id)) throw new Error(`duplicate specialist id: ${id}`);
    ids.add(id);
    const modalities = normalizeModalities(raw.modalities || []);
    if (modalities.length === 0) throw new Error(`specialist ${id} has no modalities`);
    const tasks = Array.isArray(raw.tasks)
      ? raw.tasks.filter((t) => typeof t === 'string' && t.trim() !== '').map((t) => t.trim().toLowerCase())
      : [];
    out.push({ id, modalities, tasks });
  }
  out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out;
}

/**
 * 映射 φ: L × D → 2^A。
 * 规则（确定性）：专家被激活当且仅当
 *   (a) 其至少一个模态在可用模态集合中；且
 *   (b) 其 tasks 为空，或与给定任务集有交集。
 * 返回按 id 排序的激活专家 id 数组。
 */
export function selectActiveSpecialists(specialists, availableModalities, tasks) {
  const mods = new Set(normalizeModalities(availableModalities));
  const taskSet = new Set(
    (Array.isArray(tasks) ? tasks : [])
      .filter((t) => typeof t === 'string' && t.trim() !== '')
      .map((t) => t.trim().toLowerCase())
  );
  const active = [];
  for (const sp of specialists) {
    const modalityOk = sp.modalities.some((m) => mods.has(m));
    if (!modalityOk) continue;
    const taskOk = sp.tasks.length === 0 || sp.tasks.some((t) => taskSet.has(t));
    if (!taskOk) continue;
    active.push(sp.id);
  }
  active.sort();
  return active;
}

/**
 * 为激活专家构造输入包（论文 ψtask 输出中的 activated_agents[].input 语义）。
 * 纯函数：不调用模型，只做确定性拼装。
 */
export function buildDispatchPlan({ specialists, availableModalities, tasks, patientContext, modalityData }) {
  const activeIds = selectActiveSpecialists(specialists, availableModalities, tasks);
  const byId = new Map(specialists.map((s) => [s.id, s]));
  const mods = new Set(normalizeModalities(availableModalities));
  const taskList = (Array.isArray(tasks) ? tasks : []).filter((t) => typeof t === 'string' && t.trim() !== '');
  const data = modalityData && typeof modalityData === 'object' ? modalityData : {};
  const plan = [];
  for (const id of activeIds) {
    const sp = byId.get(id);
    const usableModalities = sp.modalities.filter((m) => mods.has(m));
    const relevantTasks = sp.tasks.length === 0
      ? taskList
      : taskList.filter((t) => sp.tasks.includes(t.trim().toLowerCase()));
    const modalityRefs = usableModalities.map((m) => ({
      modality: m,
      reference: typeof data[m] === 'string' ? data[m] : data[m] == null ? null : JSON.stringify(data[m]),
    }));
    plan.push({
      agent: id,
      modalities: usableModalities,
      tasks: relevantTasks,
      patientContext: typeof patientContext === 'string' ? patientContext : '',
      modalityRefs,
    });
  }
  return plan;
}

/**
 * 确定性证据装配协议（论文 Eq.6 的字符串拼接部分）。
 * 输入专家结果数组 [{agent, findings, confidence, weight?}]，输出推理输入字符串。
 * 不计算权重；weight 若提供则作为注解呈现。
 */
export function assembleEvidenceInput({ patientContext, tasks, results }) {
  if (!Array.isArray(results)) throw new TypeError('results must be an array');
  const lines = [];
  lines.push('## Patient Context');
  lines.push(typeof patientContext === 'string' && patientContext ? patientContext : '(none)');
  lines.push('');
  lines.push('## Clinical Decision Tasks');
  const taskList = (Array.isArray(tasks) ? tasks : []).filter((t) => typeof t === 'string' && t.trim() !== '');
  if (taskList.length === 0) lines.push('(none)');
  else taskList.forEach((t, i) => lines.push(`${i + 1}. ${t}`));
  lines.push('');
  lines.push('## Specialist Evidence');
  if (results.length === 0) {
    lines.push('(no specialist evidence available)');
  } else {
    for (const r of results) {
      const agent = r && typeof r.agent === 'string' ? r.agent : 'unknown';
      const findings = r && typeof r.findings === 'string' ? r.findings : '';
      const conf = r && typeof r.confidence === 'number' && Number.isFinite(r.confidence) ? r.confidence : null;
      const weight = r && typeof r.weight === 'number' && Number.isFinite(r.weight) ? r.weight : null;
      const parts = [`- agent: ${agent}`];
      if (conf !== null) parts.push(`confidence: ${conf}`);
      if (weight !== null) parts.push(`weight: ${weight}`);
      parts.push(`findings: ${findings}`);
      lines.push(parts.join(' | '));
    }
  }
  return lines.join('\n');
}

/**
 * 有界交互历史 H(C)。
 */
export function createHistory(maxEntries = DEFAULT_MAX_HISTORY) {
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_HISTORY;
  const entries = [];
  return {
    append(entry) {
      entries.push({ ...entry, at: entries.length });
      while (entries.length > limit) entries.shift();
      return entries.length;
    },
    list() {
      return entries.map((e) => ({ ...e }));
    },
    size() {
      return entries.length;
    },
    limit,
  };
}

/**
 * 并发受限的并行执行器（确定性调度顺序，结果按输入顺序返回）。
 * runner(item, index) 返回 Promise。失败按 maxRetries 重试，最终失败记录为 {ok:false,error}。
 */
export async function runWithConcurrency(items, runner, { maxConcurrency = DEFAULT_MAX_CONCURRENCY, maxRetries = DEFAULT_MAX_RETRIES } = {}) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  if (typeof runner !== 'function') throw new TypeError('runner must be a function');
  const limit = Number.isInteger(maxConcurrency) && maxConcurrency > 0 ? maxConcurrency : DEFAULT_MAX_CONCURRENCY;
  const retries = Number.isInteger(maxRetries) && maxRetries >= 0 ? maxRetries : DEFAULT_MAX_RETRIES;
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    for (;;) {
      const idx = cursor++;
      if (idx >= items.length) return;
      let attempt = 0;
      for (;;) {
        try {
          const value = await runner(items[idx], idx);
          results[idx] = { ok: true, value };
          break;
        } catch (err) {
          if (attempt >= retries) {
            results[idx] = { ok: false, error: err && err.message ? err.message : String(err) };
            break;
          }
          attempt += 1;
        }
      }
    }
  }
  const workers = [];
  const n = Math.min(limit, items.length);
  for (let i = 0; i < n; i += 1) workers.push(worker());
  await Promise.all(workers);
  return results;
}

/* ------------------------------------------------------------------ *
 * 宿主集成辅助：病例解析、子 Agent 派发与证据注入
 * ------------------------------------------------------------------ */

/** 读取消息列表中的模型可见文本。 */
export function requestText(messages) {
  if (!Array.isArray(messages)) return '';
  return messages.flatMap((message) => {
    if (!message || typeof message !== 'object') return [];
    if (typeof message.content === 'string') return [message.content];
    if (!Array.isArray(message.content)) return [];
    return message.content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text);
  }).join('\n');
}

/**
 * 从真实用户回合解析结构化病例输入。只有出现 `AVAILABLE_MODALITIES:` 行才视为
 * 编排病例，避免普通对话被自动派发。
 */
export function parseCasePrompt(messages) {
  const text = requestText(messages);
  if (!text) return null;
  const parsed = {
    availableModalities: [],
    tasks: [],
    patientContext: '',
    modalityData: {},
  };
  let found = false;
  for (const line of text.split(/\r?\n/)) {
    let match = /^AVAILABLE_MODALITIES:\s*(.*)$/.exec(line);
    if (match) {
      found = true;
      parsed.availableModalities = match[1].split(',').map((item) => item.trim()).filter(Boolean);
      continue;
    }
    match = /^TASKS:\s*(.*)$/.exec(line);
    if (match) {
      parsed.tasks = match[1].split(',').map((item) => item.trim()).filter(Boolean);
      continue;
    }
    match = /^PATIENT_CONTEXT:\s*(.*)$/.exec(line);
    if (match) {
      parsed.patientContext = match[1].trim();
      continue;
    }
    match = /^MODALITY_DATA\s+([^:]+):\s*(.*)$/.exec(line);
    if (match) {
      parsed.modalityData[match[1].trim().toLowerCase()] = match[2].trim();
    }
  }
  return found && parsed.availableModalities.length > 0 ? parsed : null;
}

function specialistPrompt(item) {
  return [
    `You are the ${item.agent} specialist in a HetMedAgent orchestration.`,
    `Responsible modalities: ${item.modalities.join(', ') || '(none)'}`,
    `Task subset: ${item.tasks.join(', ') || '(none)'}`,
    '',
    'Patient context:',
    item.patientContext || '(none)',
    '',
    'Modality data references:',
    ...(item.modalityRefs.length
      ? item.modalityRefs.map((ref) => `- ${ref.modality}: ${ref.reference == null ? '(none)' : ref.reference}`)
      : ['(none)']),
    '',
    'Return concise, evidence-grounded clinical findings for the task subset above.',
    'State important uncertainties explicitly; do not invent data that is not present.',
  ].join('\n');
}

function lastAssistantText(session) {
  if (!session || typeof session.snapshotEvents !== 'function') return '';
  const events = session.snapshotEvents();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event || event.type !== 'assistant/message') continue;
    const content = event.data && event.data.message ? event.data.message.content : null;
    if (!Array.isArray(content)) continue;
    const text = content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim();
    if (text) return text;
  }
  return '';
}

function withTimeout(promise, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function selectionOf(agent, modelSelection) {
  const current = agent.model && typeof agent.model.current === 'function' ? agent.model.current() : null;
  if (current && current.provider && current.model) return current;
  const options = agent.options || {};
  if (options.provider && options.model) {
    return {
      provider: options.provider,
      model: options.model,
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    };
  }
  if (modelSelection && modelSelection.provider && modelSelection.model) return modelSelection;
  return null;
}

async function runSpecialistAgent({ ctx, item, selection, cwd, timeoutMs, signal, childSessions }) {
  if (signal && signal.aborted) throw new Error('parent turn aborted before specialist dispatch');
  const sessionId = randomUUID();
  const agentOptions = {
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
  };
  const handle = await ctx.agents.create({
    sessionId,
    ...(cwd ? { meta: { cwd } } : {}),
    agentOptions,
  });
  const child = handle.agent;
  childSessions.add(String(child.id));
  try {
    child.followup({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: specialistPrompt(item) }],
      source: { kind: 'user' },
    });
    await withTimeout(
      child.whenIdle(),
      timeoutMs,
      `specialist ${item.agent} timed out after ${timeoutMs}ms`,
    );
    const findings = lastAssistantText(child.session);
    if (!findings) throw new Error(`specialist ${item.agent} returned no assistant findings`);
    return { findings, confidence: null, weight: null };
  } finally {
    childSessions.delete(String(child.id));
    try {
      await handle.dispose();
    } catch {
      // 子会话清理失败不改变已收集的专家结果。
    }
  }
}

function evidenceMessage(evidence) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{
      type: 'text',
      text: [
        evidence,
        '',
        'Use the assembled specialist evidence above for the final clinical reasoning.',
        'Do not claim evidence from specialists listed as degraded or absent.',
      ].join('\n'),
    }],
    source: {
      kind: 'hetmed-orchestrator',
      form: 'notice',
      summary: 'Specialist evidence assembled for this case.',
    },
  };
}

/**
 * 在真实宿主回合中执行 Algorithm 1 骨架。子 Agent 使用父 Agent 的同一
 * provider/model 路由，保证专家输出来自真实模型回合而不是静态模板。
 */
function installHostOrchestration(ctx, service, { timeoutMs }) {
  const childSessions = new Set();
  const handledTurns = new Set();

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (!decision || decision.kind === 'reject') return decision;
    const { agent, messages, turn, step, signal, modelSelection } = payload;
    if (step !== 1 || (signal && signal.aborted)) return decision;
    if (!agent || childSessions.has(String(agent.id))) return decision;

    const caseInput = parseCasePrompt(messages);
    if (!caseInput) return decision;

    const turnKey = String(agent.id) + ':' + String(turn);
    if (handledTurns.has(turnKey)) return decision;
    handledTurns.add(turnKey);
    if (handledTurns.size > MAX_HANDLED_TURNS) {
      const oldest = handledTurns.values().next().value;
      handledTurns.delete(oldest);
    }

    const selection = selectionOf(agent, modelSelection);
    if (!selection) {
      ctx.logger?.warn?.('hetmedOrchestrator: no provider/model route available for specialist dispatch');
      return decision;
    }
    const cwd = agent.session && agent.session.header ? agent.session.header.cwd : undefined;

    let result;
    try {
      result = await service.orchestrate({
        availableModalities: caseInput.availableModalities,
        tasks: caseInput.tasks,
        patientContext: caseInput.patientContext,
        modalityData: caseInput.modalityData,
        runner: (item) => runSpecialistAgent({
          ctx,
          item,
          selection,
          cwd,
          timeoutMs,
          signal,
          childSessions,
        }),
      });
    } catch (error) {
      ctx.logger?.warn?.(
        'hetmedOrchestrator: host orchestration failed: '
        + (error && error.message ? error.message : String(error)),
      );
      return decision;
    }
    if (!result || !result.plan || result.plan.length === 0) return decision;
    return {
      ...decision,
      messages: [...decision.messages, evidenceMessage(result.evidence)],
    };
  });
}

/* ------------------------------------------------------------------ *
 * DSH 插件装配
 * ------------------------------------------------------------------ */

export function apply(ctx, config = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const configured = Array.isArray(cfg.specialists) && cfg.specialists.length > 0
    ? cfg.specialists
    : DEFAULT_SPECIALISTS;
  const specialists = normalizeSpecialists(configured);
  const maxConcurrency = Number.isInteger(cfg.maxConcurrency) && cfg.maxConcurrency > 0 ? cfg.maxConcurrency : DEFAULT_MAX_CONCURRENCY;
  const maxRetries = Number.isInteger(cfg.maxRetries) && cfg.maxRetries >= 0 ? cfg.maxRetries : DEFAULT_MAX_RETRIES;
  const timeoutMs = Number.isInteger(cfg.timeoutMs) && cfg.timeoutMs > 0 ? cfg.timeoutMs : DEFAULT_TIMEOUT_MS;
  const history = createHistory(cfg.maxHistory);
  const policy = Object.freeze({ maxConcurrency, maxRetries, timeoutMs, maxHistory: history.limit });

  const state = {
    lastPlan: null,
    lastEvidence: null,
    lastErrors: [],
  };

  const service = {
    specialists,
    policy,
    normalizeModalities,
    selectActiveSpecialists: (modalities, tasks) => selectActiveSpecialists(specialists, modalities, tasks),
    buildDispatchPlan: (args) => buildDispatchPlan({ ...args, specialists }),
    assembleEvidenceInput,
    history,
    getState: () => ({ ...state, historySize: history.size(), policy }),
    /**
     * 执行一次编排：plan → 并行派发 → 收集 → 装配证据。
     * runner(planItem) 由调用方提供（真实专家调用）；宿主入口会提供真实子 Agent runner。
     */
    async orchestrate({ availableModalities, tasks, patientContext, modalityData, runner }) {
      if (typeof runner !== 'function') throw new TypeError('runner must be a function');
      const plan = buildDispatchPlan({ specialists, availableModalities, tasks, patientContext, modalityData });
      state.lastPlan = plan;
      history.append({ kind: 'plan', agents: plan.map((p) => p.agent), tasks: Array.isArray(tasks) ? tasks.slice() : [] });
      const wrapped = plan.map((item) => async () => {
        return withTimeout(
          Promise.resolve(runner(item)),
          timeoutMs,
          `specialist ${item.agent} timed out after ${timeoutMs}ms`,
        );
      });
      const settled = await runWithConcurrency(wrapped, (fn) => fn(), { maxConcurrency, maxRetries });
      const results = [];
      const errors = [];
      settled.forEach((r, i) => {
        const agent = plan[i].agent;
        if (r.ok) {
          const v = r.value || {};
          results.push({
            agent,
            findings: typeof v.findings === 'string' ? v.findings : '',
            confidence: typeof v.confidence === 'number' && Number.isFinite(v.confidence) ? v.confidence : null,
            weight: typeof v.weight === 'number' && Number.isFinite(v.weight) ? v.weight : null,
          });
        } else {
          errors.push({ agent, error: r.error });
        }
      });
      state.lastErrors = errors;
      const evidence = assembleEvidenceInput({ patientContext, tasks, results });
      state.lastEvidence = evidence;
      history.append({ kind: 'collect', ok: results.map((r) => r.agent), failed: errors.map((e) => e.agent) });
      return { plan, results, errors, evidence };
    },
  };

  ctx.provide(`${PREFIX}`, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}.state`,
      order: 40,
      text: () => {
        const s = service.getState();
        const agents = s.lastPlan ? s.lastPlan.map((p) => p.agent).join(', ') : '(none)';
        const failed = s.lastErrors.length ? s.lastErrors.map((e) => e.agent).join(', ') : '(none)';
        return [
          '## HetMedAgent Orchestration State',
          `Registered specialists: ${specialists.map((x) => x.id).join(', ') || '(none)'}`,
          `Last activated specialists: ${agents}`,
          `Last failed specialists: ${failed}`,
          `Interaction history entries: ${s.historySize}`,
          `Dispatch policy: concurrency=${maxConcurrency}, timeoutMs=${timeoutMs}, maxRetries=${maxRetries}`,
        ].join('\n');
      },
    });
  }

  if (ctx.agents && typeof ctx.on === 'function') {
    installHostOrchestration(ctx, service, { timeoutMs });
  }

  return service;
}
