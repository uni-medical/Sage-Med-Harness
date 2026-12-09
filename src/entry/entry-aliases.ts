// LOCKED: false
import { readFileSync, lstatSync } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readDataTextSync, statDataFileSync } from '../shared/data-file.js'

const ENTRY_ID_RE = /^(skill|mcp|cli|dsh-plugin):[a-z0-9._-]+\/[a-z0-9._-]+\/[a-z0-9._-]+$/

export function defaultEntryAliasesPath(): string {
  return resolve(dirname(dirname(fileURLToPath(import.meta.url))), '..', 'data', 'entry-aliases.json')
}

function parseEntryAliasesObject(raw: unknown, currentIds?: ReadonlySet<string>): Record<string, string> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Entry aliases must be an object')
  const doc = raw as Record<string, unknown>
  if (doc.schema_version !== 1 || doc.artifact !== 'dsh-med-entry-aliases' || doc.aliases === null || typeof doc.aliases !== 'object' || Array.isArray(doc.aliases)) {
    throw new Error('Entry aliases schema is invalid')
  }
  const aliases: Record<string, string> = {}
  for (const [droppedId, canonicalValue] of Object.entries(doc.aliases as Record<string, unknown>)) {
    if (typeof canonicalValue !== 'string' || !ENTRY_ID_RE.test(droppedId) || !ENTRY_ID_RE.test(canonicalValue) || droppedId === canonicalValue) {
      throw new Error(`Entry alias identity is invalid: ${droppedId}`)
    }
    if (currentIds !== undefined && (currentIds.has(droppedId) || !currentIds.has(canonicalValue))) continue
    aliases[droppedId] = canonicalValue
  }
  return aliases
}

export async function loadEntryAliases(path = defaultEntryAliasesPath(), currentIds?: ReadonlySet<string>): Promise<Record<string, string> | undefined> {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4 * 1024 * 1024) throw new Error('Entry alias index must be a regular file no larger than 4 MiB')
    return parseEntryAliasesObject(JSON.parse(await readFile(path, 'utf8')), currentIds)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

let cachedBundled: { key: string; aliases: Record<string, string> } | undefined

export function resolveBundledEntryAlias(id: string, path = defaultEntryAliasesPath()): string | undefined {
  if (!ENTRY_ID_RE.test(id)) return undefined
  try {
    const { path: realPath, info } = statDataFileSync(path)
    if (!info.isFile() || info.size > 4 * 1024 * 1024) return undefined
    const lstatInfo = lstatSync(realPath)
    if (lstatInfo.isSymbolicLink()) return undefined
    const key = `${realPath}:${info.size}:${info.mtimeMs}`
    if (cachedBundled?.key !== key) {
      cachedBundled = { key, aliases: parseEntryAliasesObject(JSON.parse(readDataTextSync(path))) }
    }
    return cachedBundled.aliases[id]
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    return undefined
  }
}
