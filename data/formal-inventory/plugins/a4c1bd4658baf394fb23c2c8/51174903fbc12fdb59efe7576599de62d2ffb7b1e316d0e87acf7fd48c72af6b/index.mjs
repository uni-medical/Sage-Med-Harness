// LOCKED: false
// LOCKED: false
import { Buffer } from 'node:buffer';

export const name = 'healthcare-agent-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'healthcareAgentMemory';
const DEFAULT_RETENTION_DAYS = 180;
const DEFAULT_MAX_HISTORY_ENTRIES = 5;
const DEFAULT_MAX_HISTORY_CHARS = 4000;
const DEFAULT_MAX_CONVERSATION_CHARS = 12000;
const DAY_MS = 24 * 60 * 60 * 1000;

const SECTION_KEYS = ['symptoms', 'diagnosis', 'advice', 'medications', 'followUp'];

const SECTION_LABELS = {
  symptoms: 'Symptoms',
  diagnosis: 'Diagnosis',
  advice: 'Advice',
  medications: 'Medications',
  followUp: 'Follow-up',
};

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const int = Math.floor(value);
  if (int < min) return min;
  if (int > max) return max;
  return int;
}

function toTimestamp(value) {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/**
 * 从一段自由文本中抽取某个小节的内容。
 * 识别形如 "Symptoms: ..." / "症状：..." 的行首标签，直到下一个已知标签或文本结束。
 */
export function extractSection(text, key) {
  if (!isNonEmptyString(text) || !SECTION_KEYS.includes(key)) return '';
  const label = SECTION_LABELS[key];
  const lines = text.split(/\r?\n/);
  const collected = [];
  let active = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const match = /^([A-Za-z][A-Za-z \-]{1,30})\s*[:：]\s*(.*)$/.exec(line);
    if (match) {
      const head = match[1].trim().toLowerCase();
      const isKnown = SECTION_KEYS.some(
        (k) => SECTION_LABELS[k].toLowerCase() === head,
      );
      if (isKnown) {
        active = head === label.toLowerCase();
        if (active && match[2].trim().length > 0) collected.push(match[2].trim());
        continue;
      }
    }
    if (active && line.length > 0) collected.push(line);
  }
  return normalizeText(collected.join(' '));
}

/**
 * 将一次问诊的完整消息序列压缩为结构化摘要。
 * 纯确定性：按角色与关键词抽取，不做生成式改写。
 * messages: [{role:'patient'|'doctor'|'assistant'|'user', content:string, at?:number|string|Date}]
 */
export function summarizeConsultation(messages, options = {}) {
  if (!Array.isArray(messages)) {
    throw new TypeError('summarizeConsultation: messages must be an array');
  }
  const maxChars = clampInt(options.maxChars, 1200, 80, 20000);
  const patientLines = [];
  const doctorLines = [];
  let firstAt = null;
  let lastAt = null;

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    // 保留换行结构：结构化区块按行提取，行内空白仍归一化。
    const content = typeof msg.content === 'string' ? msg.content.trim() : '';
    if (content.length === 0) continue;
    const at = toTimestamp(msg.at);
    if (at !== null) {
      if (firstAt === null || at < firstAt) firstAt = at;
      if (lastAt === null || at > lastAt) lastAt = at;
    }
    const role = typeof msg.role === 'string' ? msg.role.toLowerCase() : '';
    if (role === 'patient' || role === 'user') patientLines.push(content);
    else if (role === 'doctor' || role === 'assistant' || role === 'agent') {
      doctorLines.push(content);
    }
  }

  const patientText = patientLines.join('\n');
  const doctorText = doctorLines.join('\n');

  const labelledSymptoms = extractSection(patientText, 'symptoms');
  const diagnosis = extractSection(doctorText, 'diagnosis');
  const advice = extractSection(doctorText, 'advice');
  const medications = extractSection(doctorText, 'medications');
  const followUp = extractSection(doctorText, 'followUp');

  // 未打标签的患者叙述保留原文，但不凭空补上结构化标签。
  const symptoms = labelledSymptoms || truncate(patientText, 400);
  const hasStructuredLabel = Boolean(
    labelledSymptoms || diagnosis || advice || medications || followUp,
  );

  const parts = [];
  if (symptoms && hasStructuredLabel) parts.push(`Symptoms: ${symptoms}`);
  if (diagnosis) parts.push(`Diagnosis: ${diagnosis}`);
  if (advice) parts.push(`Advice: ${advice}`);
  if (medications) parts.push(`Medications: ${medications}`);
  if (followUp) parts.push(`Follow-up: ${followUp}`);

  let summary = parts.join('\n');
  if (summary.length === 0) {
    // 没有结构化标签时退回单行原文摘要，避免注入多行自由文本。
    summary = truncate(normalizeText(patientText || doctorText), maxChars);
  }
  summary = truncate(summary, maxChars);

  return {
    summary,
    sections: { symptoms, diagnosis, advice, medications, followUp },
    messageCount: messages.length,
    startedAt: firstAt,
    endedAt: lastAt,
  };
}

function truncate(text, maxChars) {
  if (typeof text !== 'string') return '';
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1)}…`;
}

/**
 * 按时间阈值淘汰过期历史条目。
 * entries: [{summary:string, endedAt:number|string|Date, ...}]
 * 返回 { kept, dropped }，不修改入参。
 */
export function pruneHistory(entries, options = {}) {
  if (!Array.isArray(entries)) {
    throw new TypeError('pruneHistory: entries must be an array');
  }
  const retentionDays = clampInt(options.retentionDays, DEFAULT_RETENTION_DAYS, 0, 36500);
  const now = toTimestamp(options.now);
  const nowTs = now === null ? Date.now() : now;
  const cutoff = nowTs - retentionDays * DAY_MS;

  const kept = [];
  const dropped = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') {
      dropped.push(entry);
      continue;
    }
    const ts = toTimestamp(entry.endedAt);
    if (ts === null) {
      // 无时间戳的条目无法判定是否过期，保留但排在后面。
      kept.push({ entry, ts: null });
      continue;
    }
    if (ts < cutoff) dropped.push(entry);
    else kept.push({ entry, ts });
  }

  kept.sort((a, b) => {
    if (a.ts === null && b.ts === null) return 0;
    if (a.ts === null) return 1;
    if (b.ts === null) return -1;
    return b.ts - a.ts;
  });

  return { kept: kept.map((k) => k.entry), dropped };
}

/**
 * 选择要注入提示的历史条目：先淘汰过期，再按时间倒序取前 N 条，并受字符预算约束。
 */
export function selectHistoryForPrompt(entries, options = {}) {
  const { kept } = pruneHistory(entries, options);
  const maxEntries = clampInt(options.maxHistoryEntries, DEFAULT_MAX_HISTORY_ENTRIES, 0, 100);
  const maxChars = clampInt(options.maxHistoryChars, DEFAULT_MAX_HISTORY_CHARS, 0, 200000);
  const selected = [];
  let used = 0;
  for (const entry of kept) {
    if (selected.length >= maxEntries) break;
    const text = normalizeText(entry && entry.summary);
    if (text.length === 0) continue;
    if (used + text.length > maxChars) {
      const remaining = maxChars - used;
      if (remaining <= 0) break;
      selected.push({ ...entry, summary: truncate(text, remaining) });
      used = maxChars;
      break;
    }
    selected.push({ ...entry, summary: text });
    used += text.length;
  }
  return selected;
}

/**
 * 渲染注入提示的文本块。
 */
export function renderMemoryBlock({ conversation = [], history = [], options = {} } = {}) {
  const maxConversationChars = clampInt(
    options.maxConversationChars,
    DEFAULT_MAX_CONVERSATION_CHARS,
    0,
    400000,
  );
  const lines = [];

  const historyEntries = selectHistoryForPrompt(history, options);
  if (historyEntries.length > 0) {
    lines.push('## Prior consultations (History Memory)');
    for (const entry of historyEntries) {
      const when = toTimestamp(entry.endedAt);
      const stamp = when === null ? 'unknown date' : new Date(when).toISOString().slice(0, 10);
      lines.push(`- [${stamp}] ${entry.summary}`);
    }
  }

  const convoLines = [];
  let used = 0;
  for (const msg of Array.isArray(conversation) ? conversation : []) {
    if (!msg || typeof msg !== 'object') continue;
    const content = normalizeText(msg.content);
    if (content.length === 0) continue;
    const role = typeof msg.role === 'string' ? msg.role.toLowerCase() : 'unknown';
    const line = `${role}: ${content}`;
    if (used + line.length > maxConversationChars) {
      const remaining = maxConversationChars - used;
      if (remaining > 0) convoLines.push(truncate(line, remaining));
      break;
    }
    convoLines.push(line);
    used += line.length;
  }
  if (convoLines.length > 0) {
    lines.push('## Current consultation (Conversation Memory)');
    lines.push(...convoLines);
  }

  return lines.join('\n');
}

/**
 * 创建记忆存储。纯内存，不读写外部文件。
 */
export function createMemoryStore(config = {}) {
  const retentionDays = clampInt(config.retentionDays, DEFAULT_RETENTION_DAYS, 0, 36500);
  const maxHistoryEntries = clampInt(
    config.maxHistoryEntries,
    DEFAULT_MAX_HISTORY_ENTRIES,
    0,
    100,
  );
  const maxHistoryChars = clampInt(config.maxHistoryChars, DEFAULT_MAX_HISTORY_CHARS, 0, 200000);
  const maxConversationChars = clampInt(
    config.maxConversationChars,
    DEFAULT_MAX_CONVERSATION_CHARS,
    0,
    400000,
  );
  const maxSummaryChars = clampInt(config.maxSummaryChars, 1200, 80, 20000);

  const conversations = new Map();
  const histories = new Map();

  function conversationKey(patientId) {
    return isNonEmptyString(patientId) ? patientId : 'default';
  }

  return {
    options: {
      retentionDays,
      maxHistoryEntries,
      maxHistoryChars,
      maxConversationChars,
      maxSummaryChars,
    },

    appendMessage(patientId, message) {
      if (!message || typeof message !== 'object') {
        throw new TypeError('appendMessage: message must be an object');
      }
      const key = conversationKey(patientId);
      const list = conversations.get(key) || [];
      list.push({
        role: typeof message.role === 'string' ? message.role : 'unknown',
        content: typeof message.content === 'string' ? message.content : '',
        at: toTimestamp(message.at) ?? Date.now(),
      });
      conversations.set(key, list);
      return list.length;
    },

    getConversation(patientId) {
      return (conversations.get(conversationKey(patientId)) || []).slice();
    },

    getHistory(patientId) {
      return (histories.get(conversationKey(patientId)) || []).slice();
    },

    /**
     * 结束当前问诊：压缩为摘要写入 History Memory，并清空 Conversation Memory。
     */
    endConsultation(patientId, options = {}) {
      const key = conversationKey(patientId);
      const messages = conversations.get(key) || [];
      if (messages.length === 0) {
        return { entry: null, dropped: [] };
      }
      const result = summarizeConsultation(messages, {
        maxChars: clampInt(options.maxChars, maxSummaryChars, 80, 20000),
      });
      const endedAt = result.endedAt ?? toTimestamp(options.now) ?? Date.now();
      const entry = {
        summary: result.summary,
        sections: result.sections,
        messageCount: result.messageCount,
        startedAt: result.startedAt,
        endedAt,
      };
      const existing = histories.get(key) || [];
      const next = [...existing, entry];
      const { kept, dropped } = pruneHistory(next, {
        retentionDays,
        now: toTimestamp(options.now) ?? Date.now(),
      });
      histories.set(key, kept);
      conversations.set(key, []);
      return { entry, dropped };
    },

    renderBlock(patientId) {
      const key = conversationKey(patientId);
      return renderMemoryBlock({
        conversation: conversations.get(key) || [],
        history: histories.get(key) || [],
        options: {
          retentionDays,
          maxHistoryEntries,
          maxHistoryChars,
          maxConversationChars,
        },
      });
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('apply: ctx is required');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new TypeError('apply: ctx.systemPrompt.context is required');
  }

  const store = createMemoryStore(config);
  const activePatient = isNonEmptyString(config.patientId) ? config.patientId : 'default';

  ctx.systemPrompt.context({
    name: `${PREFIX}/memory`,
    order: clampInt(config.order, 40, -1000, 1000),
    text: () => {
      const block = store.renderBlock(activePatient);
      if (block.length === 0) return '';
      return [
        'The following memory is maintained by the healthcare agent memory plugin.',
        'Use History Memory to avoid re-asking established facts; use Conversation Memory for the current visit.',
        block,
      ].join('\n');
    },
  });

  ctx.provide(`${PREFIX}Memory`, {
    appendMessage: (message, patientId) => store.appendMessage(patientId ?? activePatient, message),
    getConversation: (patientId) => store.getConversation(patientId ?? activePatient),
    getHistory: (patientId) => store.getHistory(patientId ?? activePatient),
    endConsultation: (options, patientId) =>
      store.endConsultation(patientId ?? activePatient, options),
    renderBlock: (patientId) => store.renderBlock(patientId ?? activePatient),
    options: store.options,
  });
}
