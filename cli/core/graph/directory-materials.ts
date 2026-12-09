// LOCKED: false
import {createHash} from 'node:crypto'
import {lstat, open, realpath} from 'node:fs/promises'
import {isAbsolute, relative, resolve, sep} from 'node:path'
import type {CapabilityRegistry} from './capability-registry.js'
import {parseEcosystemUnitInventory} from '../../dev-commands/forge/ecosystem/ecosystem-extract.js'
import type {SourceSnapshot} from './relation-evidence.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'
import {boundedText, exactKeys, record} from './directory-task-spec.js'
import {retrievalTokens} from '../../commands/search/capability-retrieval.js'

const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
export interface MaterialRef {
  id: string; entryId: string; kind: 'unit-inventory-fact' | 'archived-source' | 'user-inventory-material'
  repository: string; revision: string; source: string; locator: string | null
  archiveRef: string; archiveSha256: string; contentSha256: string
  supports: string[]; characters: number; bytes: number; truncationRisk: boolean
}

interface CapturedMaterial {ref: MaterialRef; text: string; tokens?: Set<string>}

function sliceCharacters(text: string, start: number, end: number, characters: number): string {
  if (start === end || text.length === characters) return text.slice(start, end)
  let index = 0, offset = 0, from = 0
  for (const character of text) {
    if (index === start) from = offset
    if (index === end) break
    index++
    offset += character.length
  }
  return text.slice(from, offset)
}

/** Only text registered by trusted loaders is readable. Actions never take filesystem paths. */
export class DirectoryMaterials {
  private texts = new Map<string, CapturedMaterial>()
  private byEntry = new Map<string, CapturedMaterial[]>()
  private entries: Map<string, CapabilityRegistry['implementations'][number]>
  constructor(registry: CapabilityRegistry) {
    this.entries = new Map(registry.implementations.map(entry => [entry.id, entry]))
  }
  fingerprint(): string {return snapshotDigest([...this.texts.keys()].sort())}
  private entry(id: string) {
    const e = this.entries.get(id)
    if (!e) throw Error('unknown material Entry')
    return e
  }
  private put(value: Omit<MaterialRef, 'id' | 'characters' | 'bytes' | 'contentSha256'>, text: string) {
    const bytes = Buffer.byteLength(text)
    if (bytes > 8 * 1024 * 1024) throw Error('material exceeds captured-text bound')
    let characters = text.length
    if (bytes !== text.length) {
      for (const character of text) if (character.length === 2) characters--
    }
    const body = {...value, contentSha256: sha256(text), characters, bytes}
    const ref = {...body, id: 'material:' + snapshotDigest(body)}
    const existing = this.texts.get(ref.id)
    if (existing) return existing.ref
    Object.freeze(ref.supports)
    const material = {ref: Object.freeze(ref), text}
    this.texts.set(ref.id, material)
    const entries = this.byEntry.get(value.entryId)
    if (entries) entries.push(material)
    else this.byEntry.set(value.entryId, [material])
    return material.ref
  }
  addSnapshot(entryId: string, snapshot: SourceSnapshot, archiveRef: string) {
    const e = this.entry(entryId)
    if (snapshot.repository.toLowerCase() !== e.source.repository.toLowerCase() || snapshot.revision !== e.source.revision || !/^[a-f0-9]{40}$/.test(snapshot.revision) || sha256(snapshot.content) !== snapshot.sha256) throw Error('material source identity/digest mismatch')
    return this.put({entryId, kind: 'archived-source', repository: snapshot.repository, revision: snapshot.revision, source: snapshot.sourceUrl, locator: snapshot.locator, archiveRef, archiveSha256: snapshot.sha256, supports: [], truncationRisk: snapshot.truncationRisk}, snapshot.content)
  }
  addUnit(entryId: string, raw: unknown, archiveRef: string, archiveSha256: string) {
    const e = this.entry(entryId), unit = parseEcosystemUnitInventory(raw)
    if (!/^[a-f0-9]{64}$/.test(archiveSha256) || unit.source.repository.toLowerCase() !== e.source.repository.toLowerCase() || unit.source.revision !== e.source.revision || unit.type !== e.type || unit.callable !== e.callable || ![e.id, e.semanticId].includes(unit.suggestedId)) throw Error('inventory identity mismatch; explicit legacy migration required')
    return unit.facts.map((fact, n) => this.put({entryId, kind: 'unit-inventory-fact', repository: unit.source.repository, revision: unit.source.revision, source: fact.source, locator: fact.locator ?? 'facts/' + n, archiveRef, archiveSha256, supports: [...fact.supports], truncationRisk: /SOURCE EXCERPT|excerpt-sha256/.test((fact.locator ?? '') + fact.content)}, fact.content))
  }
  /** 数据：经用户集合校验的实际材料；算法：保存有内容摘要的读取窗口，不把它标为已审核上游原文。 */
  addUserMaterial(entryId: string, material: {source: string; content: string}, archiveRef: string, archiveSha256: string) {
    const entry = this.entry(entryId)
    if (!entry.userEntry || !/^[a-f0-9]{64}$/.test(archiveSha256)) throw Error('user material requires a current user inventory binding')
    return this.put({entryId, kind: 'user-inventory-material', ...entry.source, source: material.source, locator: null, archiveRef, archiveSha256, supports: [], truncationRisk: false}, material.content)
  }
  list(entryId: string, question = ''): MaterialRef[] {
    this.entry(entryId)
    const terms = [...new Set(retrievalTokens(question))]
    return (this.byEntry.get(entryId) ?? []).map(material => {
      if (!terms.length) return {material, score: 0}
      const tokens = material.tokens ??= new Set(retrievalTokens(material.text))
      return {material, score: terms.filter(term => tokens.has(term)).length}
    }).sort((a, b) => b.score - a.score || a.material.ref.id.localeCompare(b.material.ref.id))
      .map(row => structuredClone(row.material.ref))
  }
  read(id: string, start = 0, length = 4000) {
    const material = this.texts.get(id)
    if (!material || !Number.isInteger(start) || !Number.isInteger(length) || start < 0 || length < 1 || length > 16000) throw Error('unknown material or invalid window')
    const {characters} = material.ref
    if (start > characters) throw Error('material window starts beyond content')
    const end = Math.min(start + length, characters)
    const content = sliceCharacters(material.text, start, end, characters)
    return {material: structuredClone(material.ref), start, length: end - start, offsetUnit: 'unicode-code-point' as const, content, excerptSha256: sha256(content), truncated: start !== 0 || end < characters || material.ref.truncationRisk, evidenceKind: 'source-excerpt' as const, runtimeVerified: false as const}
  }
}

async function boundedLocalFile(path: string, allowedRoot: string, maxBytes: number): Promise<Buffer> {
  const root = await realpath(allowedRoot), target = resolve(root, path), rel = relative(root, target)
  if (!rel || isAbsolute(rel) || rel.split(sep).includes('..')) throw Error('material path escapes managed root')
  let cursor = root
  for (const part of rel.split(sep)) {
    cursor = resolve(cursor, part)
    if ((await lstat(cursor)).isSymbolicLink()) throw Error('material symlink refused')
  }
  const canonical = await realpath(target), actual = relative(root, canonical)
  if (isAbsolute(actual) || actual.split(sep).includes('..')) throw Error('material canonical path escapes root')
  const handle = await open(canonical, 'r')
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.size > maxBytes) throw Error('material file type/size rejected')
    const bytes = await handle.readFile(), after = await handle.stat()
    if (bytes.length > maxBytes || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) throw Error('material changed while reading')
    return bytes
  } finally {await handle.close()}
}

/** Caller-owned manifest; it cannot be supplied by a model action. No source HTTP. */
export async function loadDirectoryUnitMaterials(materials: DirectoryMaterials, manifestPath: string, allowedRoot: string) {
  const bytes = await boundedLocalFile(manifestPath, allowedRoot, 262144), manifest: unknown = JSON.parse(bytes.toString('utf8'))
  if (!record(manifest)) throw Error('invalid material manifest')
  exactKeys(manifest, ['schemaVersion', 'units'])
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.units) || manifest.units.length > 100) throw Error('invalid material units')
  for (const unit of manifest.units) {
    if (!record(unit)) throw Error('invalid material unit')
    exactKeys(unit, ['entryId', 'path', 'sha256'])
    if (!boundedText(unit.entryId) || !boundedText(unit.path, 2000) || typeof unit.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(unit.sha256)) throw Error('invalid material unit reference')
    const content = await boundedLocalFile(unit.path, allowedRoot, 8 * 1024 * 1024)
    if (sha256(content) !== unit.sha256) throw Error('inventory archive digest mismatch')
    materials.addUnit(unit.entryId, JSON.parse(content.toString('utf8')), unit.path, unit.sha256)
  }
}
