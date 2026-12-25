// LOCKED: false
export const name = 'healthjev-context-memory';
export const inject = ['systemPrompt'];
export const DEFAULT_CONFIG = {
  sectionOrder: 60,
  sharedL0: [],
  sharedL1: [],
  maxFacts: 24,
  maxReusable: 12,
  maxEpisodes: 24,
  maxEpisodeChars: 280,
  maxItemChars: 400,
  maxRetrievedFacts: 5,
  maxRetrievedReusable: 3,
  maxRetrievedEpisodes: 2,
  maxPromptChars: 1800,
  gateMinSupport: 1,
  gateMinTrust: 0.6,
  gateAllowRevision: true,
  sensitivePatterns: [],
  redaction: '[EXCLUDED]',
  autoTraceTurns: true,
  defaultVisibility: 'private',
  relevanceMinScore: 0,
  boostKinds: [],
  maxBufferedMessages: 8,
  maxBufferedChars: 1200,
  maxSessions: 64,
  factLabels: {
    '偏好': ['preference', 'prefer', '偏好', '喜好'],
    '过敏': ['allergy', 'allergies', '过敏'],
    '诊断': ['diagnosis', '诊断'],
    '用药': ['medication', 'medications', '用药', '药物'],
    'routine': ['routine', 'routines', '作息', '习惯'],
    'goal': ['goal', 'goals', '目标']
  }
};
function toText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try { return JSON.stringify(value); } catch (_err) { return String(value); }
}
function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}
function toFiniteNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}
function clamm(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}
function troncateText(value, limit) {
  const text = toText(value);
  const max = Math.max(1, Math.floor(toFiniteNumber(limit, 280)));
  if (text.length <= max) return text;
  return max > 1 ? text.slice(0, max - 1) + '…' : text.slice(0, max);
}
function toArray(value) {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined) return [];
  return [value];
}
function normalizeShared(value) {
  if (Array.isArray(value)) return value.map(v => toText(v).trim()).filter(Boolean);
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return [];
}
function normalizeKey(value) {
  const raw = toText(value).trim().toLowerCase();
  let out = '';
  let lastDash = false;
  for (const ch of raw) {
    const code = ch.codePointAt(0);
    if (code === 32 || code === 9 || code === 10 || code === 13) {
      if (out && !lastDash) { out += '-'; lastDash = true; }
    } else {
      out += ch;
      lastDash = false;
    }
  }
  while (out.endsWith('-')) out = out.slice(0, -1);
  return out;
}
function hashString(value) {
  let h = 216613721;
  for (const ch of toText(value)) h = (h * 31 + ch.codePointAt(0)) % 216613721;
  return Math.floor(h).toString(36);
}
function slugify(value) {
  const raw = toText(value).trim().toLowerCase();
  let out = '';
  let lastDash = false;
  for (const ch of raw) {
    const code = ch.codePointAt(0);
    const keep = (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || (code >= 13312 && code <= 40959);
    if (keep) { out += ch; lastDash = false; }
    else if (out && !lastDash) { out += '-'; lastDash = true; }
  }
  while (out.endsWith('-')) out = out.slice(0, -1);
  return out || ('item-' + hashString(value));
}
function normalizeSteps(value) {
  if (Array.isArray(value)) return value.map(v => toText(v).trim()).filter(Boolean);
  if (typeof value === 'string') {
    let normalized = value.split('->').join(';').split('→').join(';').split('；').join(';');
    normalized = normalized.split(String.fromCharCode(10)).join(';').split(String.fromCharCode(13)).join(';');
    return normalized.split(';').map(v => v.trim()).filter(Boolean);
  }
  if (value && typeof value === 'object') return Object.values(value).map(v => toText(v).trim()).filter(Boolean);
  return [];
}
function mergeUnique(a, b) {
  const out = [];
  const seen = new Set();
  for (const value of [...normalizeShared(a), ...normalizeShared(b)]) {
    const text = toText(value).trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}
function isSpace(ch) {
  const code = ch.codePointAt(0);
  return code === 32 || code === 9 || code === 10 || code === 13;
}
function isLabelBoundary(ch) {
  return isSpace(ch) || ch === ',' || ch === '，' || ch === ';' || ch === '；' || ch === '。';
}
function isValueEnd(ch) {
  const code = ch.codePointAt(0);
  return code === 10 || code === 13 || ch === ';' || ch === '；' || ch === '。';
}
function extractAfterLabel(source, label) {
  const lowerSource = source.toLowerCase();
  const lowerLabel = label.toLowerCase();
  const results = [];
  let pos = 0;
  while (pos < lowerSource.length) {
    const idx = lowerSource.indexOf(lowerLabel, pos);
    if (idx < 0) break;
    pos = idx + lowerLabel.length;
    if (idx > 0 && !isLabelBoundary(source[idx - 1])) continue;
    let cursor = idx + label.length;
    while (cursor < source.length && isSpace(source[cursor])) cursor++;
    if (source[cursor] !== ':' && source[cursor] !== '：') continue;
    cursor++;
    while (cursor < source.length && isSpace(source[cursor])) cursor++;
    let end = cursor;
    while (end < source.length && !isValueEnd(source[end])) end++;
    const value = source.slice(cursor, end).trim();
    if (value) results.push(value);
  }
  return results;
}
export function resolveConfig(config = {}) {
  const src = config && typeof config === 'object' ? config : {};
  const cfg = { ...DEFAULT_CONFIG, ...src };
  if (src.shared && typeof src.shared === 'object') {
    if (src.sharedL0 === undefined && src.shared.L0 !== undefined) cfg.sharedL0 = src.shared.L0;
    if (src.sharedL1 === undefined && src.shared.L1 !== undefined) cfg.sharedL1 = src.shared.L1;
  }
  cfg.sharedL0 = normalizeShared(cfg.sharedL0);
  cfg.sharedL1 = normalizeShared(cfg.sharedL1);
  cfg.sensitivePatterns = Array.isArray(cfg.sensitivePatterns) ? cfg.sensitivePatterns.slice() : [];
  cfg.boostKinds = Array.isArray(cfg.boostKinds) ? cfg.boostKinds.slice() : [];
  cfg.factLabels = { ...DEFAULT_CONFIG.factLabels, ...(cfg.factLabels && typeof cfg.factLabels === 'object' ? cfg.factLabels : {}) };
  return cfg;
}
export function redactText(text, config = {}) {
  const cfg = resolveConfig(config);
  let out = toText(text);
  for (const pattern of cfg.sensitivePatterns) {
    if (!pattern) continue;
    try {
      const source = pattern instanceof RegExp ? pattern.source : toText(pattern);
      const flags = pattern instanceof RegExp ? (pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g') : 'gi';
      out = out.replace(new RegExp(source, flags), cfg.redaction);
    } catch (_err) {}
  }
  return out;
}
function containsSensitive(text, cfg) {
  const sourceText = toText(text);
  for (const pattern of cfg.sensitivePatterns) {
    if (!pattern) continue;
    try {
      const source = pattern instanceof RegExp ? pattern.source : toText(pattern);
      const flags = pattern instanceof RegExp ? pattern.flags.split('g').join('') : 'i';
      if (new RegExp(source, flags).test(sourceText)) return true;
    } catch (_err) {}
  }
  return false;
}
function isSensitiveItem(item, cfg) {
  if (typeof item === 'string') return containsSensitive(item, cfg);
  if (!item || typeof item !== 'object') return false;
  if (item.sensitive === true) return true;
  const visibility = toText(item.visibility ?? '').toLowerCase();
  if (visibility === 'restricted' || visibility === 'sensitive') return true;
  return containsSensitive(toText(item), cfg);
}
export function createMemory(config = {}) {
  const cfg = resolveConfig(config);
  return {
    L0: normalizeShared(cfg.sharedL0),
    L1: normalizeShared(cfg.sharedL1),
    L2: [],
    L3: [],
    L4: [],
    excludedCount: 0,
    episodeCount: 0,
    gateStats: { admitted: 0, rejected: 0 },
    meta: { schema: 1, lastInducedAt: null }
  };
}
export function tokenize(text) {
  const source = toText(text).toLowerCase();
  const chunks = [];
  let current = '';
  let currentType = '';
  const flush = () => {
    if (current) {
      chunks.push({ text: current, type: currentType });
      current = '';
      currentType = '';
    }
  };
  for (const ch of source) {
    const code = ch.codePointAt(0);
    const isLatin = (code >= 48 && code <= 57) || (code >= 97 && code <= 122);
    const isCjk = code >= 13312 && code <= 40959;
    const type = isLatin ? 'latin' : isCjk ? 'cjk' : '';
    if (!type) { flush(); continue; }
    if (currentType && currentType !== type) flush();
    current += ch;
    currentType = type;
  }
  flush();
  const out = [];
  for (const chunk of chunks) {
    if (chunk.type === 'latin') {
      if (chunk.text.length >= 2) out.push(chunk.text);
    } else {
      out.push(chunk.text);
      if (chunk.text.length > 2) {
        for (let i = 0; i < chunk.text.length - 1; i += 1) out.push(chunk.text.slice(i, i + 2));
      }
    }
  }
  return Array.from(new Set(out));
}
export function computeRelevance(queryTokens, fields) {
  const qTokens = Array.isArray(queryTokens) ? queryTokens : tokenize(queryTokens);
  if (!qTokens.length) return 0;
  const hay = new Set();
  for (const field of toArray(fields)) {
    if (field === null || field === undefined) continue;
    if (Array.isArray(field)) {
      for (const sub of field) for (const token of tokenize(toText(sub))) hay.add(token);
    } else {
      for (const token of tokenize(toText(field))) hay.add(token);
    }
  }
  let score = 0;
  for (const token of qTokens) if (hay.has(token)) score += 1;
  return score;
}
export function classfyItem(item, config = {}) {
  const cfg = resolveConfig(config);
  if (typeof item === 'string') return containsSensitive(item, cfg) ? 'exclude' : 'L4';
  if (!item || typeof item !== 'object') return 'exclude';
  if (isSensitiveItem(item, cfg) || item.exclude === true) return 'exclude';
  const layer = toText(item.layer ?? '').toUpperCase();
  if (layer === 'L0' || layer === 'L1') return 'exclude';
  if (layer === 'L2') return 'L2';
  if (layer === 'L3') return 'L3';
  if (layer === 'L4') return 'L4';
  const type = toText(item.type ?? item.kind ?? item.category ?? '').toLowerCase();
  const hasSteps = item.steps !== undefined && item.steps !== null;
  if (type.includes('procedur') || type.includes('procedure') || type.includes('lesson') || type === 'sop' || type === 'workflow' || hasSteps || item.actions !== undefined || item.procedure !== undefined) return 'L3';
  if (item.transient === true || item.stability === 'transient' || item.durability === 'transient' || type.includes('transient') || type === 'event' || type === 'episode' || item.summary !== undefined) return 'L4';
  if (item.key !== undefined && item.value !== undefined) return 'L2';
  if (type === 'fact' || type === 'profile_fact' || type === 'profileFact') return 'L2';
  return 'L4';
}
export function extractLabeledFacts(text, config = {}) {
  const cfg = resolveConfig(config);
  const source = toText(text);
  if (!source) return [];
  const out = [];
  const seen = new Set();
  for (const [kind, labels] of Object.entries(cfg.factLabels)) {
    for (const rawLabel of toArray(labels)) {
      const label = toText(rawLabel).trim();
      if (!label) continue;
      for (const value of extractAfterLabel(source, label)) {
        if (containsSensitive(value, cfg)) continue;
        const key = kind + ':' + normalizeKey(value);
        const marker = key + '|' + value;
        if (seen.has(marker)) continue;
        seen.add(marker);
        out.push({ key, kind, value, source: 'text_label' });
      }
    }
  }
  return out;
}
export function gateCandidate(candidate, existing, config = {}) {
  const cfg = resolveConfig(config);
  if (!candidate || typeof candidate !== 'object') return { admitted: false, id: null, action: null, reason: 'invalid' };
  const title = toText(candidate.title ?? candidate.name ?? candidate.label ?? '').trim();
  const rawId = toText(candidate.id ?? candidate.key ?? '').trim();
  const id = rawId || (title ? 'proc:' + slugify(title) : null);
  if (!id) return { admitted: false, id: null, action: null, reason: 'missing_identity' };
  if (isSensitiveItem(candidate, cfg) || candidate.exclude === true) return { admitted: false, id, action: null, reason: 'sensitive' };
  const badStatus = candidate.status === 'failed' || candidate.status === 'rejected' || candidate.status === 'pending' || candidate.status === 'unverified' || candidate.verified === false;
  const badOutcome = candidate.success === false || candidate.outcome === 'failure' || candidate.outcome === 'failed' || candidate.feedback === 'failure' || candidate.failed === true;
  const badContra = candidate.contradicted === true || candidate.controdicted === true || candidate.rejected === true;
  if (badStatus || badOutcome || badContra) return { admitted: false, id, action: null, reason: 'rejected' };
  const steps = normalizeSteps(candidate.steps ?? candidate.actions ?? candidate.procedure ?? candidate.workflow);
  if (!steps.length) return { admitted: false, id, action: null, reason: 'missing_steps' };
  const support = Math.max(0, Math.floor(toFiniteNumber(candidate.support, 1)));
  const verified = candidate.verified === true || candidate.status === 'verified';
  const trust = clamm(candidate.trust ?? candidate.confidence ?? (verified ? 0.9 : 0.7), 0, 1);
  const minSupport = Math.max(0, toFiniteNumber(cfg.gateMinSupport, 1));
  const minTrust = clamm(cfg.gateMinTrust, 0, 1);
  if (support < minSupport) return { admitted: false, id, action: null, reason: 'low_support' };
  if (trust < minTrust) return { admitted: false, id, action: null, reason: 'low_trust' };
  const list = Array.isArray(existing) ? existing : (existing && existing.id ? [existing] : []);
  const existingItem = list.find(item => item && item.id === id) ?? null;
  if (existingItem && cfg.gateAllowRevision === false) return { admitted: false, id, action: null, reason: 'revision_disabled', existing: true };
  return { admitted: true, id, action: existingItem ? 'revise' : 'add', reason: 'admitted', title: title || id, steps, support, trust, verified, existing: Boolean(existingItem) };
}
function upsertFact(mem, item, epId, now, cfg, result) {
  if (!item || typeof item !== 'object') return false;
  const kind = (toText(item.kind ?? item.category ?? 'fact').trim().toLowerCase()) || 'fact';
  const valueInput = item.value ?? item.text ?? item.description ?? item.content;
  let key = normalizeKey(item.key ?? item.name ?? item.label ?? '');
  if (!key && valueInput !== undefined && valueInput !== null) key = normalizeKey(kind + ':' + toText(valueInput));
  if (!key) return false;
  const valueText = troncateText(redactText(toText(valueInput), cfg), cfg.maxItemChars).trim();
  if (!valueText) return false;
  if (containsSensitive(key, cfg) || containsSensitive(valueText, cfg)) { result.classified.excluded++; return false; }
  const validUntilValue = item.validUntil ?? item.expiresAt;
  const validUntil = isFiniteNumber(validUntilValue) ? validUntilValue : null;
  if (validUntil !== null && validUntil <= now) { result.classified.excluded++; return false; }
  for (const oldKeyRaw of toArray(item.replaces)) {
    const oldKey = normalizeKey(oldKeyRaw);
    if (!oldKey) continue;
    const before = mem.L2.length;
    mem.L2 = mem.L2.filter(fact => fact.key !== oldKey);
    result.classified.excluded += before - mem.L2.length;
  }
  const visibility = toText(item.visibility ?? cfg.defaultVisibility).trim() || 'private';
  const trust = clamm(item.trust ?? item.confidence ?? 0.75, 0, 1);
  const support = Math.max(1, Math.floor(toFiniteNumber(item.support, 1)));
  const idx = mem.L2.findIndex(fact => fact && fact.key === key);
  if (idx >= 0) {
    const old = mem.L2[idx];
    const changed = old.value !== valueText;
    mem.L2[idx] = {
      ...old,
      key,
      value: valueText,
      kind,
      visibility,
      trust: Math.max(toFiniteNumber(old.trust, 0), trust),
      support: Math.max(1, Math.floor(toFiniteNumber(old.support, 1))) + support,
      version: Math.max(1, Math.floor(toFiniteNumber(old.version, 1))) + (changed ? 1 : 0),
      updatedAt: now,
      lastSeenAt: now,
      sourceEpisode: epId,
      validUntil: validUntil !== null ? validUntil : (old.validUntil ?? null)
    };
    result.updated.facts.push({ key, action: changed ? 'revised' : 'updated' });
    return true;
  }
  mem.L2.push({
    key,
    value: valueText,
    kind,
    visibility,
    trust,
    support,
    addedAt: now,
    updatedAt: now,
    lastSeenAt: now,
    sourceEpisode: epId,
    version: 1,
    validUntil
  });
  result.updated.facts.push({ key, action: 'added' });
  return true;
}
function upsertReusable(mem, candidate, gate, epId, now, cfg) {
  const idx = mem.L3.findIndex(item => item && item.id === gate.id);
  const conditions = normalizeShared(candidate.conditions ?? candidate.constraints);
  const scenarios = normalizeShared(candidate.scenarios ?? candidate.branches);
  if (idx >= 0) {
    const old = mem.L3[idx];
    const mergeMode = candidate.replaceSteps === true || candidate.mergeSteps === false;
    const steps = mergeMode ? gate.steps : mergeUnique(old.steps, gate.steps);
    const updated = {
      ...old,
      id: gate.id,
      title: gate.title || old.title,
      steps,
      conditions: mergeUnique(old.conditions, conditions),
      scenarios: mergeUnique(old.scenarios, scenarios),
      trust: Math.max(toFiniteNumber(old.trust, 0), gate.trust),
      support: Math.max(1, Math.floor(toFiniteNumber(old.support, 1))) + gate.support,
      version: Math.max(1, Math.floor(toFiniteNumber(old.version, 1))) + 1,
      verified: old.verified === true || gate.verified === true,
      updatedAt: now,
      sourceEpisode: epId
    };
    mem.L3[idx] = updated;
    return { id: gate.id, action: 'revised', version: updated.version };
  }
  mem.L3.push({
    id: gate.id,
    title: gate.title,
    steps: gate.steps,
    conditions,
    scenarios,
    trust: gate.trust,
    support: gate.support,
    version: 1,
    verified: gate.verified === true,
    admitted: true,
    addedAt: now,
    updatedAt: now,
    sourceEpisode: epId
  });
  return { id: gate.id, action: 'added', version: 1 };
}
function storeEvent(mem, event, result) {
  const idx = mem.L4.findIndex(item => item && item.id === event.id);
  if (idx >= 0) {
    mem.L4[idx] = { ...mem.L4[idx], ...event };
    result.updated.events.push({ id: event.id, action: 'revised' });
  } else {
    mem.L4.push(event);
    result.updated.events.push({ id: event.id, action: 'added' });
  }
  result.classified.L4++;
}
function pruneFacts(mem, cfg, result) {
  const limit = Math.max(1, Math.floor(toFiniteNumber(cfg.maxFacts, 24)));
  if (mem.L2.length > limit) {
    mem.L2.sort((a, b) => (toFiniteNumber(b.lastSeenAt, 0) - toFiniteNumber(a.lastSeenAt, 0)) || (toFiniteNumber(b.support, 1) - toFiniteNumber(a.support, 1)));
    result.classified.excluded += mem.L2.length - limit;
    mem.L2 = mem.L2.slice(0, limit);
  }
}
function pruneReusable(mem, cfg, result) {
  const limit = Math.max(1, Math.floor(toFiniteNumber(cfg.maxReusable, 12)));
  if (mem.L3.length > limit) {
    mem.L3.sort((a, b) => (toFiniteNumber(b.updatedAt, 0) - toFiniteNumber(a.updatedAt, 0)) || (toFiniteNumber(b.support, 1) - toFiniteNumber(a.support, 1)));
    result.classified.excluded += mem.L3.length - limit;
    mem.L3 = mem.L3.slice(0, limit);
  }
}
function pruneEvents(mem, cfg, result) {
  const limit = Math.max(1, Math.floor(toFiniteNumber(cfg.maxEpisodes, 24)));
  if (mem.L4.length > limit) {
    mem.L4.sort((a, b) => toFiniteNumber(b.at, 0) - toFiniteNumber(a.at, 0));
    result.classified.excluded += mem.L4.length - limit;
    mem.L4 = mem.L4.slice(0, limit);
  }
}
function buildEpisodeSummary(ep, cfg) {
  const parts = [];
  const add = (label, value) => {
    if (value === undefined || value === null) return;
    const text = toText(value).trim();
    if (text) parts.push(label + ':' + text);
  };
  const queryText = toText(ep.query).trim();
  const userText = toText(ep.userText).trim();
  if (queryText) add('请求', queryText);
  if (userText && userText !== queryText) add('用户', userText);
  add('回复', ep.replyText ?? ep.assistantText);
  add('反馈', ep.feedback);
  add('信号', ep.signals);
  add('工具', ep.tools ?? ep.toolTraces);
  add('结果', ep.outcome);
  if (!parts.length) return '';
  return troncateText(redactText(parts.join(' | '), cfg), cfg.maxEpisodeChars);
}
export function applyInduction(memory, episode, config = {}, now = Date.now()) {
  const cfg = resolveConfig(config);
  const mem = cloneMemory(memory, cfg);
  const ep = episode && typeof episode === 'object' ? episode : {};
  const currentTime = isFiniteNumber(now) ? now : Date.now();
  const epId = toText(ep.id ?? '').trim() || ('ep:' + currentTime + ':' + (mem.episodeCount + 1));
  const result = {
    episodeId: epId,
    skipped: false,
    classified: { L0L1: 0, L2: 0, L3Admitted: 0, L3Rejected: 0, L4: 0, excluded: 0 },
    gateLog: [],
    updated: { facts: [], reusable: [], events: [] }
  };
  mem.L2 = (mem.L2 ?? []).filter(fact => {
    if (!fact) return false;
    if (isFiniteNumber(fact.validUntil) && fact.validUntil <= currentTime) { result.classified.excluded++; return false; }
    return true;
  });
  for (const rawKey of toArray(ep.retractFacts)) {
    const key = normalizeKey(rawKey);
    if (!key) continue;
    const before = mem.L2.length;
    mem.L2 = mem.L2.filter(fact => fact.key !== key);
    result.classified.excluded += before - mem.L2.length;
  }
  for (const rawId of toArray(ep.retractReusable)) {
    const id = toText(rawId).trim();
    if (!id) continue;
    const before = mem.L3.length;
    mem.L3 = mem.L3.filter(item => item.id !== id);
    result.classified.excluded += before - mem.L3.length;
  }
  for (const rawId of toArray(ep.retractEpisodes)) {
    const id = toText(rawId).trim();
    if (!id) continue;
    const before = mem.L4.length;
    mem.L4 = mem.L4.filter(item => item.id !== id);
    result.classified.excluded += before - mem.L4.length;
  }
  if (ep.sensitive === true || ep.excludeFromWriteback === true) {
    mem.excludedCount = toFiniteNumber(mem.excludedCount, 0) + 1;
    mem.episodeCount = toFiniteNumber(mem.episodeCount, 0) + 1;
    mem.meta = { ...(mem.meta ?? {}), lastInducedAt: currentTime };
    result.skipped = true;
    result.classified.excluded++;
    return { memory: mem, result };
  }
  const textForLabels = [ep.query, ep.userText, ep.text].filter(v => typeof v === 'string').join(String.fromCharCode(10));
  const extractedFacts = ep.extractFromText === false ? [] : extractLabeledFacts(textForLabels, cfg);
  const factCandidates = [...toArray(ep.facts), ...extractedFacts];
  const reusableCandidates = [...toArray(ep.reusable), ...toArray(ep.lessons), ...toArray(ep.procedures)];
  const eventCandidates = [...toArray(ep.events)];
  for (const raw of factCandidates) {
    if (typeof raw === 'string') { eventCandidates.push({ summary: raw, kind: 'text' }); continue; }
    if (!raw || typeof raw !== 'object') continue;
    if (isSensitiveItem(raw, cfg) || raw.exclude === true) { result.classified.excluded++; continue; }
    const layer = toText(raw.layer ?? '').toUpperCase();
    if (layer === 'L0' || layer === 'L1') { result.classified.L0L1++; continue; }
    const category = classfyItem(raw, cfg);
    if (category === 'exclude') { result.classified.excluded++; continue; }
    if (category === 'L3') { reusableCandidates.push(raw); continue; }
    if (category === 'L4') { eventCandidates.push(raw); continue; }
    if (upsertFact(mem, raw, epId, currentTime, cfg, result)) result.classified.L2++;
  }
  for (const raw of reusableCandidates) {
    if (typeof raw === 'string') continue;
    if (!raw || typeof raw !== 'object') continue;
    if (isSensitiveItem(raw, cfg) || raw.exclude === true) { result.classified.excluded++; continue; }
    const layer = toText(raw.layer ?? '').toUpperCase();
    if (layer === 'L0' || layer === 'L1') { result.classified.L0L1++; continue; }
    const candidate = { ...raw };
    if (candidate.success === undefined) {
      if (ep.success !== undefined) candidate.success = ep.success;
      else if (ep.feedback && typeof ep.feedback === 'object' && ep.feedback.success !== undefined) candidate.success = ep.feedback.success;
      else if (ep.outcome === 'failure' || ep.outcome === 'failed' || ep.feedback === 'failure') candidate.success = false;
    }
    const gate = gateCandidate(candidate, mem.L3, cfg);
    result.gateLog.push({ id: gate.id, admitted: gate.admitted, reason: gate.reason, action: gate.action });
    if (!gate.admitted) {
      result.classified.L3Rejected++;
      mem.gateStats = mem.gateStats ?? { admitted: 0, rejected: 0 };
      mem.gateStats.rejected = toFiniteNumber(mem.gateStats.rejected, 0) + 1;
      continue;
    }
    result.classified.L3Admitted++;
    mem.gateStats = mem.gateStats ?? { admitted: 0, rejected: 0 };
    mem.gateStats.admitted = toFiniteNumber(mem.gateStats.admitted, 0) + 1;
    result.updated.reusable.push(upsertReusable(mem, candidate, gate, epId, currentTime, cfg));
  }
  const at = isFiniteNumber(ep.timestamp) ? ep.timestamp : currentTime;
  const summary = buildEpisodeSummary(ep, cfg);
  if (summary) storeEvent(mem, { id: epId + ':trace', at, kind: 'episode_trace', summary, source: toText(ep.source ?? 'episode') }, result);
  let eventIndex = 0;
  for (const raw of eventCandidates) {
    const item = typeof raw === 'string' ? { summary: raw } : raw;
    if (!item || typeof item !== 'object') continue;
    if (isSensitiveItem(item, cfg) || item.exclude === true) { result.classified.excluded++; continue; }
    const layer = toText(item.layer ?? '').toUpperCase();
    if (layer === 'L0' || layer === 'L1') { result.classified.L0L1++; continue; }
    const validUntilValue = item.validUntil ?? item.expiresAt;
    if (isFiniteNumber(validUntilValue) && validUntilValue <= currentTime) { result.classified.excluded++; continue; }
    const rawSummary = item.summary ?? item.text ?? item.message ?? item.value ?? item.title;
    if (rawSummary === undefined || rawSummary === null) continue;
    const summaryText = troncateText(redactText(toText(rawSummary), cfg), cfg.maxEpisodeChars).trim();
    if (!summaryText) continue;
    const eventId = toText(item.id ?? '').trim() || (epId + ':event:' + (eventIndex + 1));
    eventIndex++;
    const eventAt = isFiniteNumber(item.at) ? item.at : (isFiniteNumber(item.timestamp) ? item.timestamp : at);
    const kind = (toText(item.kind ?? item.type ?? 'event').trim().toLowerCase()) || 'event';
    storeEvent(mem, { id: eventId, at: eventAt, kind, summary: summaryText, source: toText(ep.source ?? 'episode') }, result);
  }
  pruneFacts(mem, cfg, result);
  pruneReusable(mem, cfg, result);
  pruneEvents(mem, cfg, result);
  mem.episodeCount = toFiniteNumber(mem.episodeCount, 0) + 1;
  mem.excludedCount = toFiniteNumber(mem.excludedCount, 0) + result.classified.excluded;
  mem.meta = { ...(mem.meta ?? {}), lastInducedAt: currentTime };
  return { memory: mem, result };
}
export function retrieveMemory(memory, query = '', config = {}) {
  const cfg = resolveConfig(config);
  const mem = memory && typeof memory === 'object' ? memory : createMemory(cfg);
  const queryText = toText(query);
  const queryTokens = tokenize(queryText);
  const hasQuery = queryTokens.length > 0;
  const minScore = toFiniteNumber(cfg.relevanceMinScore, 0);
  const boostKinds = new Set(cfg.boostKinds.map(kind => toText(kind).toLowerCase()));
  const select = (items, fieldsOf, limit) => {
    const scored = toArray(items).map((item, index) => {
      const score = hasQuery ? computeRelevance(queryTokens, fieldsOf(item)) : 0;
      return { item, score, index, updatedAt: toFiniteNumber(item.updatedAt ?? item.at, 0), support: toFiniteNumber(item.support, 0) };
    }).filter(entry => {
      if (!hasQuery) return true;
      if (entry.score >= minScore && entry.score > 0) return true;
      if (entry.item.boost === true) return true;
      const kind = toText(entry.item.kind ?? '').toLowerCase();
      return boostKinds.has(kind);
    });
    if (hasQuery) scored.sort((a, b) => (b.score - a.score) || (b.updatedAt - a.updatedAt) || (b.support - a.support) || (a.index - b.index));
    else scored.sort((a, b) => (b.updatedAt - a.updatedAt) || (b.support - a.support) || (a.index - b.index));
    const lim = Math.max(0, Math.floor(toFiniteNumber(limit, 0)));
    return scored.slice(0, lim).map(entry => entry.item);
  };
  return {
    facts: select(mem.L2, fact => [fact.key, fact.value, fact.kind, fact.visibility], cfg.maxRetrievedFacts),
    reusable: select(mem.L3, item => [item.id, item.title, item.steps, item.conditions, item.scenarios], cfg.maxRetrievedReusable),
    episodes: select(mem.L4, item => [item.id, item.kind, item.summary, item.source], cfg.maxRetrievedEpisodes),
    query: queryText
  };
}
export function buildMemorySection(memory, query = '', config = {}) {
  const cfg = resolveConfig(config);
  const mem = memory && typeof memory === 'object' ? memory : createMemory(cfg);
  const selected = retrieveMemory(mem, query, cfg);
  const lines = [];
  lines.push('## 长期分层记忆（ctxmem：仅任务相关片段，不注入完整对话史，不替代临床决策）');
  const shared0 = normalizeShared(mem.L0);
  const shared1 = normalizeShared(mem.L1);
  if (shared0.length > 0) lines.push('L0 共享行为与安全规则：' + shared0.join('；'));
  if (shared1.length > 0) lines.push('L1 共享知识与工具索引：' + shared1.join('；'));
  lines.push('L2 稳定档案事实：');
  if (selected.facts.length > 0) {
    for (const fact of selected.facts) lines.push('- ' + troncateText(redactText(toText(fact.key) + ': ' + toText(fact.value), cfg), cfg.maxItemChars));
  } else lines.push('- 无与当前任务相关的已存记忆。');
  lines.push('L3 可复用流程：');
  if (selected.reusable.length > 0) {
    for (const item of selected.reusable) {
      let line = '- ' + toText(item.title ?? item.id) + '：' + normalizeSteps(item.steps).join(' -> ');
      const conditions = normalizeShared(item.conditions ?? item.scenarios);
      if (conditions.length > 0) line += '（适用：' + conditions.join('；') + '）';
      lines.push(troncateText(redactText(line, cfg), cfg.maxItemChars));
    }
  } else lines.push('- 无与当前任务相关的已存记忆。');
  lines.push('L4 情境轨迹（摘要）：');
  if (selected.episodes.length > 0) {
    for (const episode of selected.episodes) lines.push('- ' + troncateText(redactText(toText(episode.summary), cfg), cfg.maxEpisodeChars));
  } else lines.push('- 无与当前任务相关的已存记忆。');
  let text = lines.join(String.fromCharCode(10));
  const maxChars = Math.max(1, Math.floor(toFiniteNumber(cfg.maxPromptChars, 1800)));
  if (text.length > maxChars) text = maxChars > 1 ? text.slice(0, maxChars - 1) + '…' : text.slice(0, maxChars);
  return text;
}
function cloneMemory(memory, cfg) {
  const base = createMemory(cfg);
  if (!memory || typeof memory !== 'object') return base;
  let cloned = null;
  try { cloned = JSON.parse(JSON.stringify(memory)); } catch (_err) { cloned = null; }
  if (!cloned || typeof cloned !== 'object') return base;
  return {
    ...base,
    ...cloned,
    L0: Array.isArray(cloned.L0) ? cloned.L0.slice() : base.L0,
    L1: Array.isArray(cloned.L1) ? cloned.L1.slice() : base.L1,
    L2: Array.isArray(cloned.L2) ? cloned.L2.map(item => ({ ...item })) : [],
    L3: Array.isArray(cloned.L3) ? cloned.L3.map(item => ({ ...item })) : [],
    L4: Array.isArray(cloned.L4) ? cloned.L4.map(item => ({ ...item })) : [],
    gateStats: { ...(base.gateStats ?? {}), ...(cloned.gateStats ?? {}) },
    meta: { ...(base.meta ?? {}), ...(cloned.meta ?? {}) },
    excludedCount: toFiniteNumber(cloned.excludedCount, 0),
    episodeCount: toFiniteNumber(cloned.episodeCount, 0)
  };
}
function extractSessionId(assembleCtx) {
  if (!assembleCtx) return null;
  if (typeof assembleCtx === 'string') return assembleCtx;
  const cands = [
    assembleCtx.sessionId,
    assembleCtx.session?.id,
    assembleCtx.agent?.session?.id,
    assembleCtx.agent?.sessionId,
    assembleCtx.agent?.id,
    assembleCtx.request?.sessionId,
    assembleCtx.reqest?.sessionId,
    assembleCtx.request?.session?.id,
    assembleCtx.reqest?.session?.id
  ];
  for (const cand of cands) if (typeof cand === 'string' && cand.trim()) return cand.trim();
  return null;
}
function extractQuery(assembleCtx) {
  if (!assembleCtx || typeof assembleCtx !== 'object') return '';
  const cands = [
    assembleCtx.query,
    assembleCtx.userQuery,
    assembleCtx.request?.query,
    assembleCtx.reqest?.query,
    assembleCtx.request?.text,
    assembleCtx.reqest?.text,
    assembleCtx.message?.text
  ];
  for (const cand of cands) if (typeof cand === 'string' && cand.trim()) return cand.trim();
  return '';
}
function pickText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(pickText).filter(Boolean).join(String.fromCharCode(10));
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (value.content !== undefined) return pickText(value.content);
    if (typeof value.message === 'string') return value.message;
  }
  return '';
}
function extractMessageText(event) {
  const data = event?.data ?? {};
  const candidates = [data.message, data.content, data.text, event?.message, event?.content, event?.text];
  for (const candidate of candidates) {
    const text = pickText(candidate);
    if (text && text.trim()) return text;
  }
  return '';
}
function messageRole(type, event) {
  const role = toText(event?.data?.message?.role ?? event?.data?.role ?? '').toLowerCase();
  if (role === 'user') return 'user';
  if (role === 'assistant' || role === 'assistant') return 'assistant';
  return type.startsWith('user') ? 'user' : 'reply';
}
export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config);
  const stores = new Map();
  const buffers = new Map();
  const UNSCOPED = '__ctxmem_unscoped__';
  let lastSessionId = null;
  let forcedSessionId = null;
  function normalizeSessionId(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'object' && value.id !== undefined) return normalizeSessionId(value.id);
    const text = String(value).trim();
    return text || null;
  }
  function trimStores() {
    const limit = Math.max(1, Math.floor(toFiniteNumber(cfg.maxSessions, 64)));
    while (stores.size > limit) {
      const next = stores.keys().next();
      if (next.done) break;
      stores.delete(next.value);
      buffers.delete(next.value);
    }
  }
  function recordEpisode(sessionId, episode) {
    const normalized = normalizeSessionId(sessionId);
    const bucket = normalized ?? lastSessionId ?? UNSCOPED;
    if (normalized) lastSessionId = normalized;
    let memory = stores.get(bucket);
    if (!memory) {
      memory = createMemory(cfg);
      stores.set(bucket, memory);
      trimStores();
    }
    const { memory: nextMemory, result } = applyInduction(memory, episode, cfg, Date.now());
    stores.set(bucket, nextMemory);
    return { ...result, sessionId: bucket === UNSCOPED ? null : bucket };
  }
  const service = {
    recordEpisode(sessionId, episode) {
      if (sessionId && typeof sessionId === 'object' && episode === undefined) return recordEpisode(lastSessionId, sessionId);
      return recordEpisode(sessionId, episode);
    },
    activateSession(sessionId) {
      lastSessionId = normalizeSessionId(sessionId);
      forcedSessionId = lastSessionId;
    },
    retrieve(sessionId, query, options = {}) {
      const explicit = normalizeSessionId(sessionId);
      if (explicit) lastSessionId = explicit;
      const bucket = explicit ?? lastSessionId ?? UNSCOPED;
      let activeConfig = cfg;
      if (options && typeof options === 'object' && Object.keys(options).length > 0) activeConfig = resolveConfig({ ...cfg, ...options });
      const memory = stores.get(bucket) ?? createMemory(activeConfig);
      return retrieveMemory(memory, query, activeConfig);
    },
    snapshot(sessionId) {
      const bucket = normalizeSessionId(sessionId) ?? lastSessionId ?? UNSCOPED;
      const memory = stores.get(bucket);
      if (!memory) return null;
      try { return JSON.parse(JSON.stringify(memory)); } catch (_err) { return null; }
    },
    resetSession(sessionId) {
      const normalized = normalizeSessionId(sessionId);
      if (normalized) {
        stores.delete(normalized);
        buffers.delete(normalized);
        if (lastSessionId === normalized) lastSessionId = null;
        if (forcedSessionId === normalized) forcedSessionId = null;
        return;
      }
      if (lastSessionId) {
        stores.delete(lastSessionId);
        buffers.delete(lastSessionId);
        lastSessionId = null;
      } else {
        stores.clear();
        buffers.clear();
      }
      forcedSessionId = null;
    }
  };
  ctx.provide('ctxmemService', service);
  ctx.systemPrompt.section({
    name: 'ctxmem-layered-memory',
    order: toFiniteNumber(cfg.sectionOrder, 60),
    text: (assembleCtx) => {
      try {
        const observed = normalizeSessionId(extractSessionId(assembleCtx));
        const bucket = forcedSessionId ?? observed ?? lastSessionId ?? UNSCOPED;
        const memory = stores.get(bucket) ?? createMemory(cfg);
        return buildMemorySection(memory, extractQuery(assembleCtx), cfg);
      } catch (_err) {
        return buildMemorySection(createMemory(cfg), '', cfg);
      }
    }
  });
  function pushBuffer(sessionId, role, text) {
    const clean = troncateText(toText(text).trim(), cfg.maxBufferedChars);
    if (!clean) return;
    let buffer = buffers.get(sessionId);
    if (!buffer) {
      buffer = { messages: [], chars: 0 };
      buffers.set(sessionId, buffer);
    }
    buffer.messages.push({ role, text: clean });
    buffer.chars += clean.length;
    const maxMessages = Math.max(1, Math.floor(toFiniteNumber(cfg.maxBufferedMessages, 8)));
    const maxChars = Math.max(1, Math.floor(toFiniteNumber(cfg.maxBufferedChars, 1200)));
    while (buffer.messages.length > maxMessages || buffer.chars > maxChars) {
      if (!buffer.messages.length) break;
      const removed = buffer.messages.shift();
      buffer.chars -= removed.text.length;
    }
  }
  function episodeFromBuffer(sessionId, buffer, event) {
    const users = buffer.messages.filter(item => item.role === 'user').map(item => item.text);
    const replies = buffer.messages.filter(item => item.role !== 'user').map(item => item.text);
    const now = Date.now();
    return {
      id: 'auto:' + sessionId + ':' + toText(event?.data?.turnId ?? event?.data?.id ?? now),
      query: users.join(String.fromCharCode(10)),
      userText: users.join(String.fromCharCode(10)),
      replyText: replies.join(String.fromCharCode(10)),
      source: 'session/event:turn/end',
      timestamp: now
    };
  }
  ctx.on('session/event', (session, event) => {
    try {
      const type = toText(event?.type ?? '');
      const sid = normalizeSessionId(session?.id ?? event?.sessionId ?? event?.data?.sessionId);
      if (!sid) return;
      lastSessionId = sid;
      if (type === 'session/end' || type === 'session/closed') {
        buffers.delete(sid);
        stores.delete(sid);
        if (lastSessionId === sid) lastSessionId = null;
        if (forcedSessionId === sid) forcedSessionId = null;
        return;
      }
      if (type === 'turn/end' || type === 'turn/abort' || type === 'turn/error') {
        const buffer = buffers.get(sid);
        buffers.delete(sid);
        if (!buffer || !buffer.messages.length) return;
        if (type === 'turn/end' && cfg.autoTraceTurns !== false) recordEpisode(sid, episodeFromBuffer(sid, buffer, event));
        return;
      }
      if (cfg.autoTraceTurns === false) return;
      if (type.endsWith('/message') && !type.includes('delta') && !type.toLowerCase().includes('plugin')) {
        const text = extractMessageText(event);
        if (!text) return;
        pushBuffer(sid, messageRole(type, event), text);
      }
    } catch (_err) {}
  }, { global: true });
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      stores.clear();
      buffers.clear();
      lastSessionId = null;
      forcedSessionId = null;
    });
  }
}