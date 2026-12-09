// LOCKED: false
import { readFileSync, lstatSync } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { readDataTextSync, statDataFileSync } from '../shared/data-file.js'
import { repoPath } from '../shared/paths.js'

const ENTRY_ID_RE = /^(skill|mcp|cli|dsh-plugin):[a-z0-9._-]+\/[a-z0-9._-]+\/[a-z0-9._-]+$/

export function defaultEntryAliasesPath(): string {
  return repoPath('entryAliases')
}

function parseEntryAliasesObject(raw: unknown): Record<string, string> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('entry aliases must be an object')
  const doc = raw as Record<string, unknown>
  if (doc.schema_version !== 1 || doc.aliases === null || typeof doc.aliases !== 'object' || Array.isArray(doc.aliases)) {
    throw new Error('entry aliases requires schema_version 1 and an aliases object')
  }
  const out: Record<string, string> = {}
  for (const [dropped, canonical] of Object.entries(doc.aliases as Record<string, unknown>)) {
    if (typeof canonical !== 'string' || !ENTRY_ID_RE.test(dropped) || !ENTRY_ID_RE.test(canonical) || dropped === canonical) {
      throw new Error(`invalid entry alias mapping: ${dropped}`)
    }
    out[dropped] = canonical
  }
  return out
}

export async function loadEntryAliases(path = defaultEntryAliasesPath(), currentIds?: ReadonlySet<string>): Promise<Record<string, string> | undefined> {
  const resolved = resolve(path)
  let info
  try {
    info = await lstat(resolved)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size > 4 * 1024 * 1024) {
    throw new Error('entry aliases must be a regular file no larger than 4 MiB')
  }
  const parsed = parseEntryAliasesObject(JSON.parse(await readFile(resolved, 'utf8')))
  if (!currentIds) return parsed
  return Object.fromEntries(Object.entries(parsed).filter(([dropped, canonical]) => !currentIds.has(dropped) && currentIds.has(canonical)))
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
