// LOCKED: false
import { createHash } from 'node:crypto';
export const name = 'medctx-phisafe';
export const inject = ['systemPrompt', 'tools'];
const HASH_LENGTH = 16;
const DEFAULT_PATIENT_RULES = {
  PatientID: { action: 'hash' },
  PatientName: { action: 'replace', value: 'ANONYMIZED' },
  StudyDate: { action: 'replace', value: 'REDACTED' }
};
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function toText(value) {
  if (typeof value === 'string') return value;
  try {
    const text = JSON.stringify(value);
    return text === undefined ? 'undefined' : text;
  } catch (error) {
    void error;
    return String(value);
  }
}
function normalizeRule(rule) {
  if (!isRecord(rule) || typeof rule.action !== 'string') return null;
  if (rule.action === 'hash') return { action: 'hash' };
  if (rule.action === 'delete') return { action: 'delete' };
  if (rule.action === 'replace') {
    if (typeof rule.value !== 'string') return null;
    return { action: 'replace', value: rule.value };
  }
  if (rule.action === 'mask') {
    const maskChar = typeof rule.maskChar === 'string' && rule.maskChar.length === 1 ? rule.maskChar : '*';
    const keepPrefix = Number.isInteger(rule.keepPrefix) && rule.keepPrefix > 0 ? rule.keepPrefix : 0;
    const keepSuffix = Number.isInteger(rule.keepSuffix) && rule.keepSuffix > 0 ? rule.keepSuffix : 0;
    return { action: 'mask', maskChar, keepPrefix, keepSuffix };
  }
  return null;
}
export function normalizeFieldRules(rules) {
  if (!isRecord(rules)) return null;
  const normalized = {};
  for (const field of Object.keys(rules)) {
    const rule = normalizeRule(rules[field]);
    if (rule === null) return null;
    normalized[field] = rule;
  }
  return normalized;
}
export function resolveLevelRules(config = {}) {
  const level = isRecord(config) && typeof config.level === 'string' && config.level.length > 0 ? config.level : 'patient';
  const provided = isRecord(config) && isRecord(config.levels) ? config.levels : {};
  let rawRules = provided[level];
  if (rawRules === undefined && level === 'patient') rawRules = DEFAULT_PATIENT_RULES;
  if (rawRules === undefined) return null;
  const rules = normalizeFieldRules(rawRules);
  return rules === null ? null : { level, rules };
}
export function parseFragmentInput(input) {
  if (typeof input === 'string') {
    const text = input.trim();
    if (text.length === 0) return { ok: false, reason: 'empty_fragment' };
    if (!(text.startsWith('{') || text.startsWith('['))) return { ok: false, reason: 'unstructured_text_rejected' };
    let obj;
    try {
      obj = JSON.parse(text);
    } catch (error) {
      void error;
      return { ok: false, reason: 'invalid_json' };
    }
    if (!isRecord(obj) && !Array.isArray(obj)) return { ok: false, reason: 'unstructured_text_rejected' };
    return { ok: true, value: obj };
  }
  if (isRecord(input) || Array.isArray(input)) return { ok: true, value: input };
  return { ok: false, reason: 'unstructured_text_rejected' };
}
function hashText(value) {
  return createHash('sha256').update(toText(value), 'utf8').digest('hex').slice(0, HASH_LENGTH);
}
function maskText(value, rule) {
  const chars = Array.from(toText(value));
  const prefixCount = Math.min(rule.keepPrefix, chars.length);
  const suffixCount = Math.min(rule.keepSuffix, chars.length - prefixCount);
  const middle = chars.length - prefixCount - suffixCount;
  return chars.slice(0, prefixCount).join('') + rule.maskChar.repeat(middle) + chars.slice(chars.length - suffixCount).join('');
}
function filterRecord(item, rules) {
  const record = {};
  let dropped = 0;
  for (const key of Object.keys(item)) {
    const rule = rules[key];
    if (rule === undefined) {
      dropped += 1;
      continue;
    }
    if (rule.action === 'delete') {
      dropped += 1;
      continue;
    }
    if (rule.action === 'replace') {
      record[key] = rule.value;
      continue;
    }
    if (rule.action === 'hash') {
      record[key] = hashText(item[key]);
      continue;
    }
    if (rule.action === 'mask') {
      record[key] = maskText(item[key], rule);
      continue;
    }
    return { ok: false, reason: 'invalid_field_rules', record: null, dropped };
  }
  return { ok: true, record, dropped };
}
export function filterFragment(fragment, rules) {
  const normalized = normalizeFieldRules(rules);
  if (normalized === null) return { ok: false, reason: 'invalid_field_rules', records: [], dropped: 0 };
  if (Array.isArray(fragment)) {
    const records = [];
    let dropped = 0;
    for (const item of fragment) {
      if (!isRecord(item)) {
        dropped += 1;
        continue;
      }
      const filtered = filterRecord(item, normalized);
      if (!filtered.ok) return { ok: false, reason: filtered.reason, records: [], dropped: dropped + filtered.dropped };
      dropped += filtered.dropped;
      if (Object.keys(filtered.record).length > 0) records.push(filtered.record);
    }
    return { ok: true, records, dropped };
  }
  if (!isRecord(fragment)) return { ok: false, reason: 'unstructured_text_rejected', records: [], dropped: 0 };
  const filtered = filterRecord(fragment, normalized);
  if (!filtered.ok) return { ok: false, reason: filtered.reason, records: [], dropped: filtered.dropped };
  return { ok: true, records: Object.keys(filtered.record).length > 0 ? [filtered.record] : [], dropped: filtered.dropped };
}
export function prepareContextFragment(input, rules) {
  const decoded = parseFragmentInput(input);
  if (!decoded.ok) return { ok: false, reason: decoded.reason, records: [], dropped: 0 };
  return filterFragment(decoded.value, rules);
}
export function resolveSessionKey(source) {
  if (typeof source === 'string' && source.length > 0) return 'session:' + source;
  let raw = null;
  if (isRecord(source)) {
    if (typeof source.sessionId === 'string' && source.sessionId.length > 0) raw = source.sessionId;
    else if (isRecord(source.session) && typeof source.session.id === 'string' && source.session.id.length > 0) raw = source.session.id;
    else if (isRecord(source.session) && typeof source.session.sessionId === 'string' && source.session.sessionId.length > 0) raw = source.session.sessionId;
    else if (isRecord(source.agent) && isRecord(source.agent.session)) {
      const session = source.agent.session;
      if (typeof session.id === 'string' && session.id.length > 0) raw = session.id;
      else if (typeof session.sessionId === 'string' && session.sessionId.length > 0) raw = session.sessionId;
    }
  }
  return raw === null ? 'default' : 'session:' + raw;
}
export function createResearchContextStore() {
  const bySession = new Map();
  return {
    put(key, records) { bySession.set(key, records); },
    get(key) { return bySession.get(key); },
    delete(key) { bySession.delete(key); },
    clear() { bySession.clear(); }
  };
}
export function renderResearchContext(records) {
  if (!Array.isArray(records) || records.length === 0) return '';
  return 'medctx-phisafe L2 sanitized research context: ' + JSON.stringify(records);
}
export function assembleSessionContext(store, source) {
  const records = store.get(resolveSessionKey(source));
  return records === undefined ? '' : renderResearchContext(records);
}
export function apply(ctx, config = {}) {
  const resolved = resolveLevelRules(config);
  const store = createResearchContextStore();
  const order = isRecord(config) && typeof config.order === 'number' && Number.isFinite(config.order) ? config.order : 700;
  ctx.effect(() => () => { store.clear(); });
  ctx.systemPrompt.section({
    name: 'medctx-phisafe-research-context',
    order,
    text: (assembleCtx) => assembleSessionContext(store, assembleCtx)
  });
  ctx.tools.register({
    name: 'medctx_phisafe_load_fragment',
    description: 'Load a PACS/DICOM research fragment into model context after L2 PHI de-identification and structured parsing.',
    parameters: {
      type: 'object',
      properties: {
        fragment: {
          type: 'string',
          description: 'Structured research fragment as a JSON object or array string; free-form text is rejected.'
        }
      },
      required: ['fragment']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isRecord(args) || !('fragment' in args)) throw new Error('medctx_phisafe_load_fragment requires fragment');
      const key = resolveSessionKey(exec);
      if (resolved === null) {
        store.delete(key);
        return { ok: false, stored: false, reason: 'phi_level_rules_missing', recordCount: 0, dropped: 0 };
      }
      const result = prepareContextFragment(args.fragment, resolved.rules);
      if (!result.ok) {
        store.delete(key);
        return { ok: false, stored: false, reason: result.reason, recordCount: 0, dropped: result.dropped };
      }
      if (result.records.length > 0) store.put(key, result.records);
      else store.delete(key);
      return { ok: true, stored: result.records.length > 0, level: resolved.level, recordCount: result.records.length, dropped: result.dropped };
    }
  });
}