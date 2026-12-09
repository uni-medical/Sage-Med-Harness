// LOCKED: false

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { repoPath } from '../../shared/paths.js'
import { posix } from 'node:path'
import { safeSkillSourcePath } from './skill-source-paths.js'

interface ManifestEdit {
  line: number
  remove: number
  insert: string
}

interface ManifestRepair {
  sourceSha256: string
  patchedSha256: string
  reason: string
  edits: ManifestEdit[]
}

const SHA256 = /^[a-f0-9]{64}$/
let repairs: ReadonlyMap<string, ManifestRepair> | undefined

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function repairKey(repository: string, revision: string, path: string): string {
  return [repository.toLowerCase().replace(/\/$/, ''), revision, path].join('\0')
}

/** Load the reviewed frontmatter edits shipped in the package. */
function loadRepairs(): ReadonlyMap<string, ManifestRepair> {
  if (repairs !== undefined) return repairs
  const data: unknown = JSON.parse(readFileSync(repoPath('installSkillManifestRepairs'), 'utf8'))
  if (!record(data) || data.schemaVersion !== 1 || !Array.isArray(data.repairs)) {
    throw new Error('Invalid Skill manifest repair inventory')
  }
  const index = new Map<string, ManifestRepair>()
  for (const row of data.repairs as unknown[]) {
    if (!record(row)) throw new Error('Invalid Skill manifest repair')
    const { repository, revision, path, sourceSha256, patchedSha256, reason, edits } = row
    if (typeof repository !== 'string' || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(repository)
      || typeof revision !== 'string' || !/^[a-f0-9]{40}$/.test(revision)
      || typeof path !== 'string' || posix.basename(path).toLowerCase() !== 'skill.md'
      || typeof sourceSha256 !== 'string' || !SHA256.test(sourceSha256)
      || typeof patchedSha256 !== 'string' || !SHA256.test(patchedSha256)
      || typeof reason !== 'string' || reason.trim() === '' || !Array.isArray(edits) || edits.length === 0) {
      throw new Error('Invalid Skill manifest repair identity or metadata')
    }
    safeSkillSourcePath(path)
    const parsedEdits = (edits as unknown[]).map(edit => {
      if (!record(edit)) throw new Error('Invalid Skill manifest edit')
      const { line, remove, insert } = edit
      if (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 2
        || typeof remove !== 'number' || !Number.isSafeInteger(remove) || remove < 0
        || typeof insert !== 'string' || insert !== '' && (!insert.endsWith('\n') || insert.includes('\0'))) {
        throw new Error('Invalid Skill manifest line edit')
      }
      return { line, remove, insert }
    })
    const key = repairKey(repository, revision, path)
    if (index.has(key)) throw new Error('Duplicate Skill manifest repair identity')
    index.set(key, { sourceSha256, patchedSha256, reason, edits: parsedEdits })
  }
  repairs = index
  return index
}

/** Apply an approved edit only to the exact pinned manifest and only within its header. */
export function repairPinnedSkillManifest(
  source: string,
  identity: { repository: string | undefined; revision: string | undefined; path: string },
): { content: string; reason?: string } {
  if (identity.repository === undefined || identity.revision === undefined) return { content: source }
  const repair = loadRepairs().get(repairKey(identity.repository, identity.revision, identity.path))
  if (repair === undefined) return { content: source }
  if (createHash('sha256').update(source).digest('hex') !== repair.sourceSha256) {
    throw new Error('Skill manifest does not match the reviewed repair source digest')
  }
  const lines = source.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const closing = lines.findIndex((line, index) => index > 0 && /^---\r?(?:\n|$)$/.test(line))
  if (!/^\uFEFF?---\r?\n$/.test(lines[0] ?? '') || closing < 0) {
    throw new Error('Reviewed Skill manifest repair requires a delimited YAML header')
  }
  let cursor = 0
  const result: string[] = []
  for (const edit of repair.edits) {
    const start = edit.line - 1
    const end = start + edit.remove
    if (start < cursor || end > closing) throw new Error('Reviewed Skill manifest edit crosses the YAML header')
    result.push(lines.slice(cursor, start).join(''), edit.insert)
    cursor = end
  }
  const content = result.join('') + lines.slice(cursor).join('')
  if (createHash('sha256').update(content).digest('hex') !== repair.patchedSha256) {
    throw new Error('Reviewed Skill manifest repair does not match its output digest')
  }
  return { content, reason: repair.reason }
}
