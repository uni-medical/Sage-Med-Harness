// LOCKED: false
// LOCKED: false
/**
 * EHRAgent（NAACL 2024）长期记忆与医学知识上下文机制，DSH role: contextMemory。
 *
 * 论文 3.1：B(q) = LLM([I; q])，I 为 MIMIC-III 表/列语义元数据，q 为当前问题；
 * 论文 3.2：E(q) = argTopK max sim(q, q_i)，sim 取负 Levenshtein 距离，K = 4，
 *           用长期记忆中的成功案例替换固定的 few-shot 示例；
 * 附录 E.6/E.7 给出 Medical_Knowledge 与 Few_Shot_Examples 两段模板。
 *
 * 本插件只做上下文/记忆扩展：不替换原生 Agent 与原生 AgentFactory，不发起网络、
 * 文件或模型调用。当前问题来自宿主真实输入路径（agent/inbox/claimed 的 user 消息），
 * 因为回合组装（systemPrompt.assemble）发生在该消息写入会话日志之前。
 */

export const name = 'ehragent-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'ehragent-context-memory';
const DEFAULT_TOP_K = 4;
const DEFAULT_MAX_ENTRIES = 256;

/**
 * 内置默认医学知识元数据（论文附录 E.6 的 MIMIC-III 表/列词表）。
 * 宿主未通过 config.metadata 或记忆服务注入时使用，否则 B(q) 的 I 为空，机制退化。
 */
export const DEFAULT_METADATA = [
  'MIMIC-III Clinical Database (Beth Israel Deaconess Medical Center intensive care unit, 2001-2012) exposes these relational tables:',
  '- patients: SUBJECT_ID identifies one patient, with GENDER, DOB, DOD, DOD_HOSP, DOD_SSN, EXPIRE_FLAG.',
  '- admissions: HADM_ID identifies one hospital admission of a SUBJECT_ID, with ADMITTIME, DISCHTIME, DEATHTIME, ADMISSION_TYPE, ADMISSION_LOCATION, DISCHARGE_LOCATION, INSURANCE, LANGUAGE, RELIGION, MARITAL_STATUS, ETHNICITY, EDREGTIME, EDRETIME, DIAGNOSIS, HOSPITAL_EXPIRE_FLAG, HAS_CHARTEVENTS_DATA.',
  '- icustays: ICUSTAY_ID identifies one ICU stay inside a HADM_ID, with FIRST_CAREUNIT, LAST_CAREUNIT, INTIME, OUTTIME, LOS.',
  '- chartevents: charted ICU observations keyed by SUBJECT_ID, HADM_ID and ICUSTAY_ID; ITEMID points into d_items, CHARTTIME is the observation time, VALUE/VALUENUM/VALUEUOM carry the measurement, WARNING/ERROR flag alarms.',
  '- labevents: laboratory measurements keyed by SUBJECT_ID and HADM_ID; ITEMID points into d_labitems, with CHARTTIME, VALUE, VALUENUM, VALUEUOM, FLAG.',
  '- prescriptions: ordered drugs keyed by SUBJECT_ID, HADM_ID and ICUSTAY_ID, with DRUG, DRUG_TYPE, DRUG_NAME_GENERIC, PROD_STRENGTH, ROUTE, DOSE_VAL_RX, DOSE_UNIT_RX, STARTDATE, ENDDATE.',
  '- inputevents_cv / inputevents_mv, outputevents, procedureevents_mv: fluid, output and procedure events keyed by SUBJECT_ID, HADM_ID and ICUSTAY_ID, with CHARTTIME/STARTTIME/ENDTIME, ITEMID, AMOUNT, AMOUNTUOM.',
  '- diagnoses_icd and procedures_icd: SEQ_NUM plus ICD9_CODE per SUBJECT_ID and HADM_ID; d_icd_diagnoses and d_icd_procedures map ICD9_CODE to SHORT_TITLE and LONG_TITLE.',
  '- noteevents: clinical notes keyed by SUBJECT_ID and HADM_ID, with CATEGORY, DESCRIPTION, TEXT.',
  'Join keys: SUBJECT_ID -> HADM_ID -> ICUSTAY_ID; ITEMID -> d_items/d_labitems supplies label and unit semantics; CHARTTIME/STARTTIME/ENDTIME bound the time window of a question.',
].join('\n');

// ---------- 纯逻辑：Levenshtein 距离 ----------
export function levenshtein(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') {
    throw new TypeError('levenshtein expects two strings');
  }
  const s = a;
  const t = b;
  const n = s.length;
  const m = t.length;
  if (n === 0) return m;
  if (m === 0) return n;
  let prev = new Array(m + 1);
  let curr = new Array(m + 1);
  for (let j = 0; j <= m; j += 1) prev[j] = j;
  for (let i = 1; i <= n; i += 1) {
    curr[0] = i;
    const sc = s.charCodeAt(i - 1);
    for (let j = 1; j <= m; j += 1) {
      const cost = sc === t.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[m];
}

// 负 Levenshtein 距离作为相似度（越大越相似）；距离 0 归一化为 +0，避免 -0 破坏严格相等语义
export function similarity(a, b) {
  const d = levenshtein(a, b);
  return d === 0 ? 0 : -d;
}

// 归一化问题文本：小写、压缩空白、去首尾标点空白
export function normalizeQuestion(q) {
  if (typeof q !== 'string') throw new TypeError('question must be a string');
  return q.toLowerCase().replace(/\s+/g, ' ').trim();
}

// 从记忆条目中选出 TopK 最相似者；同分时按插入顺序稳定排序
export function selectTopK(question, entries, k = DEFAULT_TOP_K) {
  if (typeof question !== 'string') throw new TypeError('question must be a string');
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  if (!Number.isInteger(k) || k < 0) throw new TypeError('k must be a non-negative integer');
  const q = normalizeQuestion(question);
  const scored = entries.map((entry, index) => {
    if (!entry || typeof entry.question !== 'string') {
      throw new TypeError('each entry must have a string question');
    }
    return { entry, index, score: similarity(q, normalizeQuestion(entry.question)) };
  });
  scored.sort((x, y) => (y.score - x.score) || (x.index - y.index));
  return scored.slice(0, k).map((s) => s.entry);
}

// 构造医学知识整合提示（对应原文 3.1 的 B(q) = LLM([I; q])）
export function buildKnowledgePrompt({ metadata, question, columnDescriptions } = {}) {
  if (typeof metadata !== 'string' || metadata.length === 0) {
    throw new TypeError('metadata must be a non-empty string');
  }
  if (typeof question !== 'string' || question.length === 0) {
    throw new TypeError('question must be a non-empty string');
  }
  const cols = Array.isArray(columnDescriptions) ? columnDescriptions.filter((c) => typeof c === 'string' && c.length > 0) : [];
  const lines = [
    'Read the following data descriptions, generate the background knowledge as the context information that could be helpful for answering the question.',
    metadata,
  ];
  if (cols.length > 0) {
    lines.push('For different tables, they contain the following information:');
    lines.push(cols.join('\n'));
  }
  lines.push(`Question: ${question}`);
  lines.push('Knowledge:');
  return lines.join('\n');
}

// 构造 few-shot 示例块（对应原文 3.2 的 E(q) 替换固定示例）
export function buildFewShotBlock(entries) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  if (entries.length === 0) return '';
  const blocks = entries.map((entry) => {
    if (!entry || typeof entry.question !== 'string') {
      throw new TypeError('each entry must have a string question');
    }
    const knowledge = typeof entry.knowledge === 'string' ? entry.knowledge : '';
    const code = typeof entry.code === 'string' ? entry.code : '';
    return [
      `Question: ${entry.question}`,
      'Knowledge:',
      knowledge,
      `Solution: ${code}`,
    ].join('\n');
  });
  return blocks.join('\n\n');
}

// ---------- 记忆库 ----------
export class MemoryStore {
  constructor({ maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new TypeError('maxEntries must be a positive integer');
    }
    this.maxEntries = maxEntries;
    this.entries = [];
  }

  add(entry) {
    if (!entry || typeof entry.question !== 'string' || entry.question.length === 0) {
      throw new TypeError('entry.question must be a non-empty string');
    }
    if (typeof entry.code !== 'string' || entry.code.length === 0) {
      throw new TypeError('entry.code must be a non-empty string');
    }
    const knowledge = typeof entry.knowledge === 'string' ? entry.knowledge : '';
    const record = { question: entry.question, knowledge, code: entry.code };
    this.entries.push(record);
    while (this.entries.length > this.maxEntries) this.entries.shift();
    return record;
  }

  remove(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this.entries.length) {
      throw new RangeError('index out of range');
    }
    return this.entries.splice(index, 1)[0];
  }

  clear() {
    this.entries = [];
  }

  size() {
    return this.entries.length;
  }

  snapshot() {
    return this.entries.map((e) => ({ ...e }));
  }

  retrieve(question, k = DEFAULT_TOP_K) {
    return selectTopK(question, this.entries, k);
  }
}

// ---------- 当前问题追踪 ----------
/** 取消息正文：只读 text 内容块，忽略 source 等元数据。 */
export function userMessageText(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

function agentKey(agent) {
  if (!agent) return undefined;
  if (typeof agent === 'string') return agent;
  if (typeof agent.id === 'string') return agent.id;
  return undefined;
}

/**
 * 真实宿主在回合组装时只提供 scope/signal 及模型选择，当前用户消息尚未写入会话日志，
 * 因此当前问题取自宿主输入事件 agent/inbox/claimed 的 user 消息，按 Agent 身份隔离。
 */
export class QuestionTracker {
  constructor() {
    this.questions = new Map();
  }

  /** 记录一条被回合认领的输入；非 user 来源（注入上下文）不覆盖当前问题。 */
  claim(agent, message) {
    const key = agentKey(agent);
    if (key === undefined) return '';
    const kind = message && message.source && message.source.kind;
    if (typeof kind === 'string' && kind !== 'user') return '';
    const text = userMessageText(message);
    if (text.length === 0) return '';
    this.questions.set(key, text);
    return text;
  }

  /** 回合结束后丢弃，避免把上一轮问题带入没有新用户输入的空回合。 */
  forget(sessionId) {
    const key = agentKey(sessionId);
    if (key === undefined) return false;
    return this.questions.delete(key);
  }

  /** 已追踪的当前问题；无 Agent 身份时回退到显式传入的 question 字段。 */
  current(assembleContext) {
    const key = agentKey(assembleContext && assembleContext.agent);
    if (key !== undefined) {
      const tracked = this.questions.get(key);
      if (typeof tracked === 'string' && tracked.length > 0) return tracked;
    }
    return directQuestion(assembleContext);
  }

  size() {
    return this.questions.size;
  }
}

/** 显式问题字段：仅用于不经 Agent 回合的程序化组装与自测，真实回合由 QuestionTracker 提供。 */
export function directQuestion(assembleContext) {
  if (!assembleContext || typeof assembleContext !== 'object') return '';
  const candidates = [
    assembleContext.question,
    assembleContext.userMessage,
    assembleContext.input,
    assembleContext.variables && assembleContext.variables.question,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) return c;
  }
  return '';
}

// ---------- DSH 插件装配 ----------
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }
  const topK = Number.isInteger(config.topK) && config.topK >= 0 ? config.topK : DEFAULT_TOP_K;
  const maxEntries = Number.isInteger(config.maxEntries) && config.maxEntries >= 1 ? config.maxEntries : DEFAULT_MAX_ENTRIES;
  const columnDescriptions = Array.isArray(config.columnDescriptions)
    ? config.columnDescriptions.filter((c) => typeof c === 'string')
    : [];
  let metadata = typeof config.metadata === 'string' && config.metadata.length > 0 ? config.metadata : DEFAULT_METADATA;

  const store = new MemoryStore({ maxEntries });
  const tracker = new QuestionTracker();

  // 当前问题来源：宿主真实输入事件；turn/end 后丢弃，避免跨回合残留
  if (typeof ctx.on === 'function') {
    ctx.on('agent/inbox/claimed', ({ agent, message } = {}) => {
      tracker.claim(agent, message);
    });
    ctx.on('session/event', (session, event) => {
      if (event && event.type === 'turn/end') tracker.forget(session);
    }, { global: true });
  }

  // 医学知识整合上下文：元数据 + 列描述 + 当前问题
  ctx.systemPrompt.section({
    name: `${PREFIX}:medical-knowledge`,
    order: 40,
    text: (assembleContext) => {
      const question = tracker.current(assembleContext);
      if (!question) return '';
      if (!metadata) return '';
      try {
        return buildKnowledgePrompt({ metadata, question, columnDescriptions });
      } catch {
        return '';
      }
    },
  });

  // 长期记忆 few-shot 上下文：每次 assemble 实时检索
  ctx.systemPrompt.section({
    name: `${PREFIX}:long-term-memory`,
    order: 41,
    text: (assembleContext) => {
      const question = tracker.current(assembleContext);
      if (!question) return '';
      if (store.size() === 0) return '';
      const picked = store.retrieve(question, topK);
      if (picked.length === 0) return '';
      return buildFewShotBlock(picked);
    },
  });

  // 暴露记忆服务，供宿主/其他插件写入成功案例与注入元数据
  const service = {
    add: (entry) => store.add(entry),
    remove: (index) => store.remove(index),
    clear: () => store.clear(),
    size: () => store.size(),
    snapshot: () => store.snapshot(),
    retrieve: (question, k) => store.retrieve(question, k),
    metadata: () => metadata,
    setMetadata: (value) => {
      if (typeof value !== 'string' || value.trim().length === 0) {
        throw new TypeError('metadata must be a non-empty string');
      }
      metadata = value;
      return metadata;
    },
    topK,
  };
  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}:memory`, service);
  }
  return service;
}