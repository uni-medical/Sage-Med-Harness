// LOCKED: false
import { resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { intakeChild, intakeHash, readIntakeFile } from '../../../../../../src/entry/entry-intake-state.js'
import { stableJson } from '../../../../../../src/shared/stable-json.js'

export interface InventoryEvidenceLocation { repository: string | null; revision: string | null; path: string | null; url: string | null; anchor: string | null }
export interface InventoryEvidence { id: string; kind: string; location: InventoryEvidenceLocation; supports: string[]; content: unknown }

/** 数据：原 Inventory 固定字段；算法：拒绝缺字段、额外字段及非对象，不定义平行证据模型。 */
function fields(value: unknown, keys: string[], label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length || keys.some(key => !(key in value))) throw new Error(`Invalid ${label} fields`)
  return value as Record<string, unknown>
}
/** 数据：原五字段 evidence 记录；算法：校验现有形状和 JSON 内容，保留其来源类型与原文。 */
export function parseInventoryEvidence(value: unknown): InventoryEvidence {
  const row = fields(value, ['id', 'kind', 'location', 'supports', 'content'], 'Inventory evidence')
  for (const key of ['id', 'kind']) if (typeof row[key] !== 'string' || !row[key]) throw new Error(`Invalid evidence ${key}`)
  const location = fields(row.location, ['repository', 'revision', 'path', 'url', 'anchor'], 'evidence location')
  for (const item of Object.values(location)) if (item !== null && (typeof item !== 'string' || !item)) throw new Error('Invalid evidence location value')
  if (!Array.isArray(row.supports) || row.supports.some(item => typeof item !== 'string' || !item)) throw new Error('Invalid evidence supports')
  if (row.content === undefined) throw new Error('Missing evidence content')
  // JSON serialization also refuses cycles and bigint; null/empty content remains an auditable limitation.
  const encoded = JSON.stringify(row.content, (_key, item: unknown) => {
    if (item === undefined || ['function', 'symbol', 'bigint'].includes(typeof item) || (typeof item === 'number' && !Number.isFinite(item))) throw new Error('Evidence content must be lossless JSON')
    return item
  })
  if (encoded === undefined) throw new Error('Evidence content must be JSON')
  return { id: row.id as string, kind: row.kind as string, location: structuredClone(location) as unknown as InventoryEvidenceLocation,
    supports: [...row.supports] as string[], content: JSON.parse(encoded) as unknown }
}
/** 数据：原 Entry；算法：读取同一个 evidence[]，拒绝局部证据 ID 重复，不输出新的 claims/unitId。 */
export function readEntryEvidence(entry: Record<string, unknown>): InventoryEvidence[] {
  if (!Array.isArray(entry.evidence)) throw new Error('Inventory evidence must be an array')
  const records = entry.evidence.map(parseInventoryEvidence)
  if (new Set(records.map(record => record.id)).size !== records.length) throw new Error('Duplicate Inventory evidence id')
  validateReferences(entry, new Set(records.map(record => record.id)))
  return records
}
/** 数据：Entry 原字段和局部证据集合；算法：检查已有 evidence_refs 闭合，忽略证据 content 内其他报告自己的 ID。 */
function validateReferences(value: unknown, ids: Set<string>): void {
  if (Array.isArray(value)) { for (const item of value) validateReferences(item, ids); return }
  if (!value || typeof value !== 'object') return
  for (const [key, item] of Object.entries(value)) {
    if (key === 'evidence') continue
    if (key === 'evidence_refs') {
      if (!Array.isArray(item) || item.some(ref => typeof ref !== 'string' || !ids.has(ref))) throw new Error('Dangling or invalid Inventory evidence_refs')
    } else validateReferences(item, ids)
  }
}
/** 数据：原 Entry 和待追加的同格式事实；算法：原 ID 与引用不变，重复事实复用，新增事实分配未占用局部 ID。 */
export function appendEntryEvidence(entry: Record<string, unknown>, fact: Omit<InventoryEvidence, 'id'>): Record<string, unknown> {
  fields(fact, ['kind', 'location', 'supports', 'content'], 'new Inventory evidence')
  const records = readEntryEvidence(entry), target = stableJson(fact)
  if (records.some(({ id: _id, ...record }) => stableJson(record) === target)) return structuredClone(entry)
  let index = records.length
  const ids = new Set(records.map(record => record.id))
  while (ids.has(`evidence_${index}`)) index++
  const record = parseInventoryEvidence({ id: `evidence_${index}`, ...fact })
  return { ...structuredClone(entry), evidence: [...records, record] }
}
/** 数据：原 JSON/gzip/两字节分片 Inventory；算法：只读原始快照并按稳定身份读取已有 evidence。 */
export async function readInventoryEntryEvidence(inventoryPath: string, stableId: string): Promise<InventoryEvidence[]> {
  const path = resolve(inventoryPath), direct = await readIntakeFile(path, true)
  let bytes = direct
  if (!bytes) {
    if (!path.endsWith('.gz')) throw new Error('Only gzip Inventory supports byte parts')
    if (await readIntakeFile(path + '.part03', true)) throw new Error('Unexpected third Inventory part')
    bytes = Buffer.concat([(await readIntakeFile(path + '.part01'))!, (await readIntakeFile(path + '.part02'))!])
  }
  if (path.endsWith('.gz')) bytes = gunzipSync(bytes, { maxOutputLength: 512 * 1024 * 1024 })
  const document = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>
  if (!['entry-inventory-v1', 'entry-inventory-demo-v0.14'].includes(String(document.schema_version)) || !Array.isArray(document.entries)) throw new Error('Unsupported Inventory')
  const selected = document.entries.filter(entry => entry && typeof entry === 'object' && (entry as Record<string, unknown>).stable_id === stableId)
  if (selected.length !== 1) throw new Error('Inventory Entry is absent or duplicated')
  return readEntryEvidence(selected[0] as Record<string, unknown>)
}
/** 数据：内容寻址 evidence 与显式事务归档根；算法：解析原 location，核对完整字节摘要，拒绝路径越界。 */
export async function readEvidenceMaterial(value: unknown, transactionRoot: string): Promise<Buffer> {
  const record = parseInventoryEvidence(value), match = /^urn:sha256:([a-f0-9]{64})$/.exec(record.location.url ?? '')
  if (!match || record.location.path !== `evidence/${match[1]}.json`) throw new Error('Evidence does not use an archived content-addressed location')
  const bytes = (await readIntakeFile(intakeChild(transactionRoot, record.location.path), false, 64 * 1024 * 1024))!
  if (intakeHash(bytes) !== match[1]) throw new Error('Evidence material checksum mismatch')
  return bytes
}
