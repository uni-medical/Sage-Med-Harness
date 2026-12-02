import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stableJson } from '../shared/stable-json.js'

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const PROVIDER = /^(mcp|cli|skill|dsh-plugin):[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/
const MAX_RESPONSE_BYTES = 1024 * 1024

export interface GithubRepositorySource {
  repository: string
  providers: string[]
}

export interface GithubRepositoryCatalog {
  schemaVersion: 1
  repositories: GithubRepositorySource[]
}

export interface GithubRepositorySignal extends GithubRepositorySource {
  stars: number
  archived: boolean
  pushedAt?: string
}

export interface GithubSignalsSnapshot {
  schemaVersion: 1
  fetchedAt: string
  repositories: GithubRepositorySignal[]
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error(`${label}.${key} is not supported`)
}

function repository(value: unknown, label: string): string {
  if (typeof value !== 'string' || !REPOSITORY.test(value) || value.includes('..')) throw new Error(`${label} must be an owner/repository GitHub name`)
  return value
}

function providers(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${label} must be a non-empty array`)
  const result = value.map((item, index) => {
    if (typeof item !== 'string' || !PROVIDER.test(item)) throw new Error(`${label}[${index}] must be a Provider id`)
    return item
  })
  if (new Set(result).size !== result.length) throw new Error(`${label} must contain unique values`)
  return result.sort()
}

function isoTimestamp(value: unknown, label: string): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) throw new Error(`${label} must be an ISO timestamp`)
  return value
}

export function parseGithubRepositoryCatalog(raw: unknown, label = 'GitHub repository catalog'): GithubRepositoryCatalog {
  const source = object(raw, label)
  exactKeys(source, ['schema_version', 'repositories'], label)
  if (source.schema_version !== 1) throw new Error(`${label}.schema_version must be 1`)
  if (!Array.isArray(source.repositories)) throw new Error(`${label}.repositories must be an array`)
  const seenRepositories = new Set<string>()
  const seenProviders = new Set<string>()
  const repositories = source.repositories.map((item, index) => {
    const record = object(item, `${label}.repositories[${index}]`)
    exactKeys(record, ['repository', 'providers'], `${label}.repositories[${index}]`)
    const name = repository(record.repository, `${label}.repositories[${index}].repository`)
    const linkedProviders = providers(record.providers, `${label}.repositories[${index}].providers`)
    if (seenRepositories.has(name.toLowerCase())) throw new Error(`${label} contains duplicate repository ${name}`)
    seenRepositories.add(name.toLowerCase())
    for (const provider of linkedProviders) {
      if (seenProviders.has(provider)) throw new Error(`${label} contains duplicate Provider ${provider}`)
      seenProviders.add(provider)
    }
    return { repository: name, providers: linkedProviders }
  })
  return { schemaVersion: 1, repositories: repositories.sort((left, right) => left.repository.localeCompare(right.repository)) }
}

export function parseGithubSignalsSnapshot(raw: unknown, label = 'GitHub signals snapshot'): GithubSignalsSnapshot {
  const source = object(raw, label)
  exactKeys(source, ['schema_version', 'fetched_at', 'repositories'], label)
  if (source.schema_version !== 1) throw new Error(`${label}.schema_version must be 1`)
  if (!Array.isArray(source.repositories)) throw new Error(`${label}.repositories must be an array`)
  const catalog = parseGithubRepositoryCatalog({ schema_version: 1, repositories: source.repositories.map(item => {
    const record = object(item, `${label}.repositories item`)
    return { repository: record.repository, providers: record.providers }
  }) }, label)
  const byRepository = new Map(catalog.repositories.map(item => [item.repository.toLowerCase(), item]))
  const repositories = source.repositories.map((item, index) => {
    const record = object(item, `${label}.repositories[${index}]`)
    exactKeys(record, ['repository', 'providers', 'stars', 'archived', 'pushed_at'], `${label}.repositories[${index}]`)
    const name = repository(record.repository, `${label}.repositories[${index}].repository`)
    if (!Number.isSafeInteger(record.stars) || (record.stars as number) < 0) throw new Error(`${label}.repositories[${index}].stars must be a non-negative integer`)
    if (typeof record.archived !== 'boolean') throw new Error(`${label}.repositories[${index}].archived must be boolean`)
    const pushedAt = record.pushed_at === null ? undefined : isoTimestamp(record.pushed_at, `${label}.repositories[${index}].pushed_at`)
    const linked = byRepository.get(name.toLowerCase())
    if (linked === undefined) throw new Error(`${label} repository mapping is inconsistent`)
    return { ...linked, stars: record.stars as number, archived: record.archived, ...(pushedAt === undefined ? {} : { pushedAt }) }
  })
  return { schemaVersion: 1, fetchedAt: isoTimestamp(source.fetched_at, `${label}.fetched_at`), repositories }
}

export function githubSignalsJson(snapshot: GithubSignalsSnapshot): unknown {
  return {
    schema_version: 1,
    fetched_at: snapshot.fetchedAt,
    repositories: snapshot.repositories.map(item => ({
      repository: item.repository,
      providers: item.providers,
      stars: item.stars,
      archived: item.archived,
      pushed_at: item.pushedAt ?? null,
    })),
  }
}

async function safeJsonFile(path: string, label: string): Promise<unknown> {
  const info = await lstat(path)
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`${label} must be a real file`)
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    throw new Error(`${label} is not valid JSON`, { cause: error })
  }
}

export function defaultGithubRepositoryCatalogPath(): string {
  return resolve(dirname(dirname(fileURLToPath(import.meta.url))), '..', 'data', 'discovery', 'github-repositories.json')
}

export function defaultGithubSignalsPath(): string {
  return resolve(dirname(dirname(fileURLToPath(import.meta.url))), '..', 'data', 'discovery', 'github-signals.json')
}

export async function loadGithubRepositoryCatalog(path = defaultGithubRepositoryCatalogPath()): Promise<GithubRepositoryCatalog> {
  return parseGithubRepositoryCatalog(await safeJsonFile(resolve(path), 'GitHub repository catalog'))
}

export async function loadGithubSignalsSnapshot(path = defaultGithubSignalsPath()): Promise<GithubSignalsSnapshot> {
  return parseGithubSignalsSnapshot(await safeJsonFile(resolve(path), 'GitHub signals snapshot'))
}

export function githubSignalsByProvider(snapshot: GithubSignalsSnapshot): Map<string, GithubRepositorySignal> {
  const result = new Map<string, GithubRepositorySignal>()
  for (const item of snapshot.repositories) for (const provider of item.providers) result.set(provider, item)
  return result
}

export interface RefreshGithubSignalsOptions {
  token?: string
  now?: () => Date
  fetch?: typeof fetch
}

export async function refreshGithubSignals(catalog: GithubRepositoryCatalog, options: RefreshGithubSignalsOptions = {}): Promise<GithubSignalsSnapshot> {
  const request = options.fetch ?? fetch
  const records: GithubRepositorySignal[] = []
  for (const item of catalog.repositories) {
    const [owner, name] = item.repository.split('/')
    const response = await request(`https://api.github.com/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(name!)}`, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'awesome-dsh-med-plugin',
        'x-github-api-version': '2022-11-28',
        ...(options.token === undefined || options.token.trim() === '' ? {} : { authorization: `Bearer ${options.token}` }),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new Error(`GitHub repository request failed for ${item.repository}: HTTP ${response.status}`)
    const text = await response.text()
    if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) throw new Error(`GitHub repository response is too large for ${item.repository}`)
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (error) {
      throw new Error(`GitHub repository response is not valid JSON for ${item.repository}`, { cause: error })
    }
    const source = object(raw, `GitHub response for ${item.repository}`)
    if (!Number.isSafeInteger(source.stargazers_count) || (source.stargazers_count as number) < 0) throw new Error(`GitHub response has invalid stars for ${item.repository}`)
    if (typeof source.archived !== 'boolean') throw new Error(`GitHub response has invalid archived state for ${item.repository}`)
    const pushedAt = source.pushed_at === null ? undefined : isoTimestamp(source.pushed_at, `GitHub response pushed_at for ${item.repository}`)
    records.push({ ...item, stars: source.stargazers_count as number, archived: source.archived, ...(pushedAt === undefined ? {} : { pushedAt }) })
  }
  return { schemaVersion: 1, fetchedAt: (options.now ?? (() => new Date()))().toISOString(), repositories: records }
}

export async function writeGithubSignals(catalogPath: string, outputPath: string, options: RefreshGithubSignalsOptions = {}): Promise<GithubSignalsSnapshot> {
  const catalog = await loadGithubRepositoryCatalog(catalogPath)
  const snapshot = await refreshGithubSignals(catalog, options)
  const output = resolve(outputPath)
  await mkdir(dirname(output), { recursive: true })
  const parent = await lstat(dirname(output))
  if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error('GitHub signals output parent must be a real directory')
  const existing = await lstat(output).catch(() => undefined)
  if (existing?.isSymbolicLink() === true || (existing !== undefined && !existing.isFile())) throw new Error('GitHub signals output must be a regular file')
  await writeFile(output, stableJson(githubSignalsJson(snapshot)), 'utf8')
  return snapshot
}
