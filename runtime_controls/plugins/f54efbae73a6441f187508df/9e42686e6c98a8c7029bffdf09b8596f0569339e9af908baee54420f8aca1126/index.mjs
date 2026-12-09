// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'multicall-memory-pipeline';
export const inject = ['systemPrompt'];

const PREFIX = 'multicallMemory';
const SERVICE_NAME = `${PREFIX}Service`;
const CONTEXT_NAME = `${PREFIX}:patient-memories`;
const NO_BINDING_TEXT = 'No patient memory context available for this session.';
const NO_MEMORIES_TEXT = 'No prior patient memories available.';
const DEFAULT_MAX_ITEMS = 50;
const CONTEXT_ORDER = 50;

// ---------- 纯逻辑：内容安全过滤 ----------
// 论文的内容安全阶段会丢弃政治意识形态、种族/性别观点、歧视性表述、社会安全号、
// 密码、安全问题答案等隐私敏感内容。这里以确定性规则近似该阶段。
const SENSITIVE_PATTERNS = [
  { id: 'ssn', re: /\b\d{3}-\d{2}-\d{4}\b/ },
  { id: 'password', re: /\b(password|passcode|passwd|pwd)\b\s*[:=]?\s*\S+/i },
  { id: 'security-answer', re: /\b(security question|secret question|mother'?s maiden name|first pet name)\b/i },
  { id: 'political-ideology', re: /\b(communis|socialis|fascis|liberal|conservative|republican|democrat)\w*\b/i },
  { id: 'racial-opinion', re: /\b(race|racial|ethnic)\w*\b.{0,40}\b(inferior|superior|better|worse|should)\b/i },
  { id: 'gender-opinion', re: /\b(women|men|gender)\b.{0,40}\b(inferior|superior|belong|should not)\b/i },
  { id: 'discriminatory', re: /\b(discriminat\w*|bigot\w*|racist|sexist)\b/i },
];

export function classifySensitive(text) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  const hits = [];
  for (const pattern of SENSITIVE_PATTERNS) if (pattern.re.test(text)) hits.push(pattern.id);
  return hits;
}

export function isSafeMemory(text) {
  return classifySensitive(text).length === 0;
}

// ---------- 纯逻辑：记忆规范化与键 ----------
export function normalizeMemoryText(text) {
  if (typeof text !== 'string') throw new TypeError('memory text must be a string');
  return text.trim().replace(/\s+/g, ' ');
}

export function memoryKey(text) {
  return normalizeMemoryText(text).toLowerCase();
}

// 稳定定位：更新/删除优先按 id，其次按 key，最后按完全一致的文本回退。
// 阶段 1 的更新通常会改变文本，因此绝不能只靠新文本推导的键去匹配已有记忆。
function referenceIndex(records, reference) {
  if (!reference || typeof reference !== 'object') return -1;
  if (typeof reference.id === 'string' && reference.id) {
    const byId = records.findIndex((record) => record && record.id === reference.id);
    if (byId >= 0) return byId;
  }
  if (typeof reference.key === 'string' && reference.key) {
    const wanted = memoryKey(reference.key);
    const byKey = records.findIndex(
      (record) =>
        record &&
        ((typeof record.key === 'string' && record.key === reference.key) ||
          (typeof record.text === 'string' && memoryKey(record.text) === wanted)),
    );
    if (byKey >= 0) return byKey;
  }
  if (typeof reference.text === 'string' && reference.text) {
    const wanted = memoryKey(reference.text);
    return records.findIndex(
      (record) => record && typeof record.text === 'string' && memoryKey(record.text) === wanted,
    );
  }
  return -1;
}

function withMetadata(record, patientId, callId, stamp) {
  const text = normalizeMemoryText(typeof record.text === 'string' ? record.text : '');
  return {
    ...record,
    id: typeof record.id === 'string' && record.id ? record.id : randomUUID(),
    key: typeof record.key === 'string' && record.key ? record.key : memoryKey(text),
    text,
    patientId: typeof record.patientId === 'string' && record.patientId ? record.patientId : patientId,
    callId: typeof record.callId === 'string' && record.callId ? record.callId : callId,
    version: Number.isInteger(record.version) && record.version >= 1 ? record.version : 1,
    createdAt: typeof record.createdAt === 'string' && record.createdAt ? record.createdAt : stamp,
    updatedAt: typeof record.updatedAt === 'string' && record.updatedAt ? record.updatedAt : stamp,
  };
}

// ---------- 纯逻辑：阶段 1 审查更新 ----------
// existing: [{id,key,text,version,...}], updates: [{id|key|text, text}]
// 按已有记忆的稳定定位覆盖文本，版本 +1；找不到定位的更新被忽略（论文中由模型判断）。
export function reviewAndUpdate(existing, updates) {
  if (!Array.isArray(existing)) throw new TypeError('existing must be an array');
  if (!Array.isArray(updates)) throw new TypeError('updates must be an array');
  const memories = existing.map((memory) => ({ ...memory }));
  const updated = [];
  for (const update of updates) {
    if (!update || typeof update !== 'object') continue;
    const index = referenceIndex(memories, update);
    if (index < 0) continue;
    const previous = memories[index];
    const text =
      typeof update.text === 'string' && update.text.trim()
        ? normalizeMemoryText(update.text)
        : previous.text;
    const next = {
      ...previous,
      text,
      key: memoryKey(text),
      version: (Number.isInteger(previous.version) && previous.version >= 1 ? previous.version : 1) + 1,
      updatedAt: typeof update.updatedAt === 'string' ? update.updatedAt : previous.updatedAt || null,
    };
    if (typeof update.callId === 'string' && update.callId) next.callId = update.callId;
    memories[index] = next;
    updated.push(next);
  }
  return { memories, updated };
}

// ---------- 纯逻辑：阶段 2 删除评估 ----------
// contradictions: [{id|key|text}] 表示与新信息矛盾/过时的记忆。
export function assessDeletions(memories, contradictions) {
  if (!Array.isArray(memories)) throw new TypeError('memories must be an array');
  if (!Array.isArray(contradictions)) throw new TypeError('contradictions must be an array');
  const kept = memories.map((memory) => ({ ...memory }));
  const deleted = [];
  for (const contradiction of contradictions) {
    const index = referenceIndex(kept, contradiction);
    if (index >= 0) deleted.push(kept.splice(index, 1)[0]);
  }
  return { kept, deleted };
}

// ---------- 纯逻辑：阶段 3 新记忆生成 ----------
// 只生成严格新增的离散信息；已存在（文本相同）的记忆不得重复新增。
export function generateNewMemories(memories, candidates) {
  if (!Array.isArray(memories)) throw new TypeError('memories must be an array');
  if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
  const known = new Set(memories.map((memory) => memoryKey(memory.text)));
  const fresh = [];
  for (const candidate of candidates) {
    const raw = candidate && typeof candidate === 'object' ? candidate.text : candidate;
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const text = normalizeMemoryText(raw);
    const key = memoryKey(text);
    if (known.has(key)) continue;
    known.add(key);
    fresh.push({ text, source: (candidate && candidate.source) || null });
  }
  return fresh;
}

// ---------- 纯逻辑：阶段 4 安全过滤 ----------
export function filterUnsafe(memories) {
  if (!Array.isArray(memories)) throw new TypeError('memories must be an array');
  const safe = [];
  const rejected = [];
  for (const memory of memories) {
    const hits = classifySensitive(memory.text);
    if (hits.length === 0) safe.push(memory);
    else rejected.push({ ...memory, reasons: hits });
  }
  return { safe, rejected };
}

// ---------- 纯逻辑：完整流水线 ----------
// 顺序与论文一致：审查更新 → 删除评估 → 新记忆生成 → 内容安全过滤。
export function runPipeline({
  existing = [],
  updates = [],
  contradictions = [],
  candidates = [],
  patientId,
  callId,
  now = null,
} = {}) {
  if (typeof patientId !== 'string' || !patientId) throw new TypeError('patientId required');
  if (typeof callId !== 'string' || !callId) throw new TypeError('callId required');
  const stamp = typeof now === 'string' && now ? now : new Date().toISOString();

  const normalizedExisting = existing.map((record) => withMetadata(record, patientId, callId, stamp));
  const stage1 = reviewAndUpdate(
    normalizedExisting,
    updates.map((update) => ({ ...update, callId, updatedAt: stamp })),
  );
  const stage2 = assessDeletions(stage1.memories, contradictions);
  const stage3 = generateNewMemories(stage2.kept, candidates);
  const created = stage3.map((memory) => withMetadata({ text: memory.text }, patientId, callId, stamp));
  const stage4 = filterUnsafe([...stage2.kept, ...created]);
  const safeIds = new Set(stage4.safe.map((memory) => memory.id));

  return {
    memories: stage4.safe,
    rejected: stage4.rejected,
    deleted: stage2.deleted,
    updated: stage1.updated,
    created: created.filter((memory) => safeIds.has(memory.id)),
  };
}

// ---------- 纯逻辑：prompt 上下文渲染 ----------
export function renderMemoryContext(memories, { maxItems = DEFAULT_MAX_ITEMS } = {}) {
  if (!Array.isArray(memories)) throw new TypeError('memories must be an array');
  const limit = Number.isInteger(maxItems) && maxItems > 0 ? maxItems : DEFAULT_MAX_ITEMS;
  const list = memories.slice(0, limit);
  if (list.length === 0) return NO_MEMORIES_TEXT;
  return [
    'Prior patient memories (use only when clinically or conversationally relevant; never force or fabricate a reference):',
    ...list.map((memory, index) => `${index + 1}. ${memory.text}`),
    'Guardrails: prefer clinically relevant recall; avoid awkward, forced, or irrelevant references; decide proactively or reactively whether to reference each memory.',
  ].join('\n');
}

// ---------- 会话 → 患者绑定 ----------
// 真实宿主 Assembler 只传 {agent, scope, signal}（见 dsh-agent assembleContextFor），
// 没有 patientId 字段。因此插件必须自行维护真实会话绑定：ingest 时带 sessionId，
// 或显式调用 bindSession(sessionId, patientId)。没有绑定就没有患者记忆上下文。
function sessionIdCandidates(assembleContext) {
  const agent = assembleContext && assembleContext.agent;
  const scope = assembleContext && assembleContext.scope;
  return [
    agent && agent.id,
    agent && agent.sessionId,
    agent && agent.session && agent.session.id,
    scope && scope.id,
    scope && scope.sessionId,
  ].filter((value) => typeof value === 'string' && value.length > 0);
}

function createMemoryService(config = {}) {
  const store = new Map(); // patientId -> memories[]
  const bindings = new Map(); // sessionId -> patientId
  const persist = typeof config.persist === 'function' ? config.persist : null;
  const maxItems =
    Number.isInteger(config.maxItems) && config.maxItems > 0 ? config.maxItems : DEFAULT_MAX_ITEMS;

  function getMemories(patientId) {
    if (typeof patientId !== 'string' || !patientId) return [];
    return (store.get(patientId) || []).slice();
  }

  function setMemories(patientId, memories) {
    store.set(patientId, memories);
    if (persist) persist(patientId, memories.slice());
  }

  function bindSession(sessionId, patientId) {
    if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('sessionId required');
    if (typeof patientId !== 'string' || !patientId) throw new TypeError('patientId required');
    bindings.set(sessionId, patientId);
    return true;
  }

  function patientForSession(sessionId) {
    return typeof sessionId === 'string' ? bindings.get(sessionId) || null : null;
  }

  function ingest({ patientId, callId, sessionId, updates = [], contradictions = [], candidates = [] } = {}) {
    const existing = getMemories(patientId);
    const result = runPipeline({ existing, updates, contradictions, candidates, patientId, callId });
    setMemories(patientId, result.memories);
    if (typeof sessionId === 'string' && sessionId) bindSession(sessionId, patientId);
    return result;
  }

  function render(patientId) {
    return renderMemoryContext(getMemories(patientId), { maxItems });
  }

  function contextText(assembleContext) {
    let patientId = null;
    for (const sessionId of sessionIdCandidates(assembleContext)) {
      patientId = patientForSession(sessionId);
      if (patientId) break;
    }
    if (!patientId) return NO_BINDING_TEXT;
    return renderMemoryContext(getMemories(patientId), { maxItems });
  }

  const service = {
    name: SERVICE_NAME,
    ingest,
    getMemories,
    listMemories: getMemories,
    memoriesFor: getMemories,
    memories: getMemories,
    bindSession,
    bindPatient: bindSession,
    bind: bindSession,
    setPatient: bindSession,
    setPatientId: bindSession,
    attachPatient: bindSession,
    associatePatient: bindSession,
    patientForSession,
    render,
    contextText,
  };

  return { service, contextText };
}

const INSTALLED = new WeakMap();

// 服务查找只用于“是否已安装”的判断；取不到就落到正常注册路径。
function existingService(ctx) {
  try {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
      const fromReflect = ctx.reflect.get(SERVICE_NAME);
      if (fromReflect && typeof fromReflect.ingest === 'function') return fromReflect;
    }
    if (ctx && typeof ctx.get === 'function') {
      const fromGet = ctx.get(SERVICE_NAME);
      if (fromGet && typeof fromGet.ingest === 'function') return fromGet;
    }
  } catch {
    // 查询失败等同于“未安装”，由下面的注册路径决定结果。
  }
  return null;
}

// ---------- 插件 apply ----------
// 幂等：宿主的 profile 先加载插件，随后同一真实 ctx 还会运行 runtimeCheck；apply 必须
// 可重复执行而不重复 ctx.provide / 重复注册同名 prompt context。
export function apply(ctx, config = {}) {
  if (!ctx || !ctx.systemPrompt) throw new Error('systemPrompt service required');

  const alreadyInstalled = INSTALLED.get(ctx) || existingService(ctx);
  if (alreadyInstalled) {
    INSTALLED.set(ctx, alreadyInstalled);
    return alreadyInstalled;
  }

  const { service, contextText } = createMemoryService(config || {});

  try {
    ctx.provide(SERVICE_NAME, service);
  } catch (error) {
    // 同一进程内另一份模块实例可能已经注册过；复用已安装实例而不是让自检失败。
    const reused = existingService(ctx);
    if (reused) {
      INSTALLED.set(ctx, reused);
      return reused;
    }
    throw error;
  }

  INSTALLED.set(ctx, service);

  if (typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: CONTEXT_ORDER,
      text: (assembleContext) => contextText(assembleContext),
    });
  }

  return service;
}