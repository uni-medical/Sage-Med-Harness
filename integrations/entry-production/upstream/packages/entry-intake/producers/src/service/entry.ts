// LOCKED: false
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hash, record, stableJson, type RecordValue } from '../../../../medical-entry-common/src/index.js';
import { readEntryEvidence } from '../../../src/inventory-evidence.js';
import type { ProductionMaterial } from './materials.js';

export const ENTRY_TEMPLATE = JSON.parse(readFileSync(new URL('./entry-template.json', import.meta.url), 'utf8')) as { source: string; sourceSha256: string; templates: Record<string, RecordValue> };
export interface PreparedEntry { entry: RecordValue; materials: ProductionMaterial[]; carrier: ProductionMaterial }

/** 数据：原字段模板与模型填充值；算法：补齐固定对象，拒绝未知键和错误结构，保留false、0及业务Schema。 */
function fill(template: unknown, value: unknown, path: string): unknown {
  if (Array.isArray(template)) { assert(value == null || Array.isArray(value), path + ': expected array'); return structuredClone(value ?? template); }
  if (template && typeof template === 'object' && Object.keys(template).length) {
    const defaults = record(template, path), values = value == null ? {} : record(value, path, Object.keys(defaults));
    return Object.fromEntries(Object.entries(defaults).map(([key, item]) => [key, fill(item, values[key], path + '.' + key)]));
  }
  return structuredClone(value ?? template);
}

/** 数据：LLM原格式Entry、实际材料与仓库归属；算法：生成身份，绑定真实载体和逐字证据，未知运行结论一律留空。 */
export function prepareEntry(value: unknown, materials: ProductionMaterial[], repository: string): PreparedEntry {
  const raw = record(value, 'entry'), type = String(raw.type);
  assert(Object.hasOwn(ENTRY_TEMPLATE.templates, type), '缺生产必填：type');
  const entry = fill(ENTRY_TEMPLATE.templates[type], raw, 'entry') as RecordValue;
  assert(typeof entry.name === 'string' && entry.name.trim(), '缺生产必填：name');
  assert(typeof entry.description === 'string' && entry.description.trim(), '缺生产必填：description');
  const license = record(entry.license, 'license'); assert(license.expression === null || typeof license.expression === 'string', 'invalid_license_expression');
  const schema = record(entry.interface, 'interface');
  for (const side of ['input', 'output']) {
    const value = record(schema[side], 'interface.' + side);
    assert(value.schema === null || typeof value.schema === 'object' && !Array.isArray(value.schema), 'invalid_interface_schema');
    assert(value.schema_ref === null || typeof value.schema_ref === 'string', 'invalid_schema_ref');
  }
  const locator = record(entry.locator, 'locator');
  const carrier = materials.find(material => material.reusable && (locator.definition_file === material.location.path || entry.url && entry.url === material.location.url));
  assert(carrier, '缺生产必填：实际可读取的可复用载体，只有trace或运行结果不能入池');
  const repo = carrier.location.repository ?? repository;
  entry.id = null;
  entry.stable_id = 'entry:' + repo + ':' + type + ':' + hash(stableJson([carrier.location.path ?? carrier.location.url, entry.name])).slice(0, 32);
  for (const material of materials) {
    if (material.reusable) continue;
    try {
      const original = record(JSON.parse(material.content), 'original Entry'), source = record(original.source, 'original source'), oldLocator = record(original.locator, 'original locator');
      if (typeof original.stable_id === 'string' && original.stable_id.startsWith('entry:') && original.type === type && original.name === entry.name
        && source.repository === repo && source.revision === carrier.location.revision && oldLocator.definition_file === carrier.location.path) entry.stable_id = original.stable_id;
    } catch { /* trace/说明等普通材料不提供旧Entry身份。 */ }
  }
  entry.source = { repository: repo, revision: carrier.location.revision, url: `https://github.com/${repo}` };
  entry.url = carrier.location.url;
  assert(Array.isArray(entry.evidence) && entry.evidence.length, '缺生产必填：真实evidence');
  const evidenceIds = new Map<string, string>();
  entry.evidence = entry.evidence.map(value => {
    const evidence = record(value, 'evidence', ['id', 'kind', 'location', 'supports', 'content']);
    assert(typeof evidence.id === 'string' && !evidenceIds.has(evidence.id), 'duplicate_evidence_id');
    assert(typeof evidence.content === 'string' && evidence.content.trim(), 'evidence_content_required');
    const location = record(evidence.location ?? {}, 'evidence.location');
    const material = typeof location.anchor === 'string' ? materials.find(material => material.id === location.anchor)
      : materials.find(material => material.location.path && material.location.path === location.path || material.location.url && material.location.url === location.url);
    assert(material && material.content.includes(evidence.content), 'evidence_quote_not_in_actual_material');
    const id = 'ev:' + hash(stableJson([material.id, evidence.kind, evidence.content])); evidenceIds.set(evidence.id, id);
    assert(typeof evidence.kind === 'string' && evidence.kind.trim(), 'evidence_kind_required');
    assert(Array.isArray(evidence.supports) && evidence.supports.every(value => typeof value === 'string'), 'invalid_evidence_supports');
    return { id, kind: evidence.kind, location: { ...material.location, path: material.location.path ?? 'archive/' + material.path, anchor: material.id }, supports: evidence.supports, content: evidence.content };
  });
  // 数据：原模板中的引用；算法：转换模型临时证据ID，未知引用失败，不静默删除。
  const refs = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (key === 'evidence_refs') { assert(Array.isArray(item), 'evidence_refs_requires_array'); (value as RecordValue)[key] = item.map(id => { assert(evidenceIds.has(id), 'unknown_evidence_ref'); return evidenceIds.get(id); }); }
      else refs(item);
    }
  };
  refs(entry);
  const installation = record(entry.installation, 'installation');
  installation.status = null; installation.installation_verified = null;
  installation.sandbox_test = structuredClone(record(ENTRY_TEMPLATE.templates[type]!.installation, 'template').sandbox_test);
  installation.sandbox_preinstall = structuredClone(record(ENTRY_TEMPLATE.templates[type]!.installation, 'template').sandbox_preinstall);
  const security = record(entry.security_review, 'security_review'); security.assessment_status = 'not-assessed';
  security.source_files = [...new Set(materials.filter(material => material.reusable).map(material => material.path))];
  entry.collection = { status: 'complete', issues: [] };
  readEntryEvidence(entry);
  return { entry, materials, carrier };
}
