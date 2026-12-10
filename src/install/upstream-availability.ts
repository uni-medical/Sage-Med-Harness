// LOCKED: false
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

export interface UpstreamUnavailableRecord {
  owner: string
  repo: string
  revision: string
  checkedAt: string
  reason: string
}

interface UpstreamUnavailableFile {
  schemaVersion: 1
  kind: 'dsh-med-upstream-unavailable'
  entries: UpstreamUnavailableRecord[]
}

const PACKAGE_ROOT = resolve(dirname(dirname(fileURLToPath(import.meta.url))), '..')
let cachedIndex: Map<string, UpstreamUnavailableRecord> | undefined

function loadUnavailableIndex(): Map<string, UpstreamUnavailableRecord> {
  if (cachedIndex !== undefined) return cachedIndex
  const map = new Map<string, UpstreamUnavailableRecord>()
  const plainPath = resolve(PACKAGE_ROOT, 'data/sources/upstream-unavailable.json')
  let rawText: string | undefined
  try {
    rawText = readFileSync(plainPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      try {
        rawText = gunzipSync(readFileSync(`${plainPath}.gz`)).toString('utf8')
      } catch {
        rawText = undefined
      }
    }
  }
  if (rawText !== undefined) {
    const parsed = JSON.parse(rawText) as Partial<UpstreamUnavailableFile>
    if (parsed.schemaVersion === 1 && parsed.kind === 'dsh-med-upstream-unavailable' && Array.isArray(parsed.entries)) {
      for (const row of parsed.entries) {
        if (typeof row?.owner === 'string' && typeof row?.repo === 'string' && typeof row?.revision === 'string' && typeof row?.reason === 'string') {
          map.set(`${row.owner.toLowerCase()}/${row.repo.toLowerCase()}@${row.revision.toLowerCase()}`, row)
        }
      }
    }
  }
  cachedIndex = map
  return map
}

/** Look up whether a pinned GitHub repository revision is recorded as permanently unavailable upstream (e.g., deleted 404). */
export function lookupUnavailableUpstream(owner: string, repo: string, revision: string): UpstreamUnavailableRecord | undefined {
  return loadUnavailableIndex().get(`${owner.toLowerCase()}/${repo.toLowerCase()}@${revision.toLowerCase()}`)
}
