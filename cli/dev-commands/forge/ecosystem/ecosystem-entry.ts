import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ComponentType } from '../../../core/catalog/marketplace-types.js'
import type { GithubRepositorySignal } from './ecosystem-github-signals.js'
import { stableJsonLine } from '../../../core/shared/stable-json.js'
import { parseEntrySupportReferences } from '../../../core/catalog/entry-support.js'
import type { EntrySupportReferences } from '../../../core/catalog/entry-support.js'
import { mechanismNames, type MechanismName } from '../../../commands/create/entry-harness.js'
import { repoPath } from '../../../core/shared/paths.js'

const ENTRY_TYPES = new Set<ComponentType>(['mcp', 'cli', 'skill', 'dsh-plugin'])
const SLUG = /^[a-z0-9][a-z0-9._-]{0,127}$/
const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:/#@~-]{0,511}$/
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

export interface SemanticDataType {
  type: string
  format?: string
}

export interface EcosystemCapability {
  domain: string
  subdomain: string
  task: string
  inputs: SemanticDataType[]
  outputs: SemanticDataType[]
  dataSources: string[]
}

export interface EcosystemEntry {
  schemaVersion: 1
  taxonomyVersion: 1
  id: string
  type: ComponentType
  provider: string
  license?: string
  name: string
  sourceName: string
  sourceRef: string
  description: string
  aliases: string[]
  tags: string[]
  callable: boolean
  mechanismRole?: MechanismName
  capabilities: EcosystemCapability[]
  support?: EntrySupportReferences
}

export interface EcosystemTaxonomy {
  version: 1
  domains: string[]
}

export interface EcosystemSearchDocument {
  id: string
  entryId: string
  capabilityId?: string
  type: ComponentType
  provider: string
  license?: string
  name: string
  description: string
  aliases: string[]
  tags: string[]
  callable: boolean
  domain?: string
  subdomain?: string
  task?: string
  inputs: string[]
  outputs: string[]
  dataSources: string[]
  searchText: string
}

export interface EcosystemSearchHit {
  document: EcosystemSearchDocument
  score: number
  matched: string[]
  github?: GithubRepositorySignal
}

/** Convert the internal camelCase representation back to the public Entry JSON contract. */
export function ecosystemEntryJson(entry: EcosystemEntry): unknown {
  return {
    schema_version: entry.schemaVersion,
    taxonomy_version: entry.taxonomyVersion,
    id: entry.id,
    type: entry.type,
    provider: entry.provider,
    name: entry.name,
    source_name: entry.sourceName,
    source_ref: entry.sourceRef,
    license: entry.license ?? null,
    ...(entry.support === undefined ? {} : { support: entry.support }),
    description: entry.description,
    aliases: entry.aliases,
    tags: entry.tags,
    callable: entry.callable,
    ...(entry.mechanismRole === undefined ? {} : { mechanism_role: entry.mechanismRole }),
    capabilities: entry.capabilities.map(capability => ({
      domain: capability.domain,
      subdomain: capability.subdomain,
      task: capability.task,
      inputs: capability.inputs,
      outputs: capability.outputs,
      database: capability.dataSources,
    })),
  }
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${label}.${key} is not supported`)
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label} must be a non-empty string`)
  return value.trim()
}

function slug(value: unknown, label: string): string {
  const result = text(value, label)
  if (!SLUG.test(result) || WINDOWS_RESERVED.test(result)) throw new Error(`${label} must be a lowercase filesystem-safe slug`)
  return result
}

function stringList(value: unknown, label: string, options: { slugs?: boolean; nonEmpty?: boolean } = {}): string[] {
  if (!Array.isArray(value) || (options.nonEmpty === true && value.length === 0)) throw new Error(`${label} must be ${options.nonEmpty === true ? 'a non-empty' : 'an'} array`)
  const result = value.map((item, index) => options.slugs === true ? slug(item, `${label}[${index}]`) : text(item, `${label}[${index}]`))
  if (new Set(result).size !== result.length) throw new Error(`${label} must contain unique values`)
  return result
}

function nullableReference(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined
  const result = text(value, label)
  if (!REFERENCE.test(result) || result.includes('..') || result.includes('\\') || /[\0\r\n]/.test(result)) throw new Error(`${label} must be a safe source reference`)
  return result
}

function parseSemanticData(value: unknown, label: string): SemanticDataType[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`)
  return value.map((item, index) => {
    const source = object(item, `${label}[${index}]`)
    exactKeys(source, ['type', 'format'], `${label}[${index}]`)
    const format = source.format === undefined ? undefined : slug(source.format, `${label}[${index}].format`)
    return { type: slug(source.type, `${label}[${index}].type`), ...(format === undefined ? {} : { format }) }
  })
}

function parseCapability(value: unknown, label: string): EcosystemCapability {
  const source = object(value, label)
  exactKeys(source, ['domain', 'subdomain', 'task', 'inputs', 'outputs', 'database'], label)
  const inputs = parseSemanticData(source.inputs, `${label}.inputs`)
  const outputs = parseSemanticData(source.outputs, `${label}.outputs`)
  const dataSources = stringList(source.database, `${label}.database`, { slugs: true })
  return {
    domain: slug(source.domain, `${label}.domain`),
    subdomain: slug(source.subdomain, `${label}.subdomain`),
    task: slug(source.task, `${label}.task`),
    inputs,
    outputs,
    dataSources,
  }
}

function parseIdentity(id: string, type: ComponentType, provider: string, callable: boolean, mechanismRole?: MechanismName): { owner: string; providerName: string; unit?: string } {
  const prefix = `${type}:`
  if (!id.startsWith(prefix) || !provider.startsWith(prefix)) throw new Error('entry id and provider must use the entry type namespace')
  const idParts = id.slice(prefix.length).split('/')
  const providerParts = provider.slice(prefix.length).split('/')
  if (providerParts.length !== 2) throw new Error('entry provider must have owner/provider form')
  const [owner, providerName] = providerParts.map((part, index) => slug(part, `entry provider segment ${index}`))
  const expectedParts = callable || mechanismRole ? 3 : 2
  if (idParts.length !== expectedParts) throw new Error(`entry id must have owner/provider${expectedParts === 3 ? '/unit' : ''} form`)
  const parsedIdParts = idParts.map((part, index) => slug(part, `entry id segment ${index}`))
  if (parsedIdParts[0] !== owner || parsedIdParts[1] !== providerName) throw new Error('entry provider must be the parent of entry id')
  if (!callable && type !== 'dsh-plugin') throw new Error('only a provider-level dsh-plugin entry may be non-callable')
  return { owner: owner!, providerName: providerName!, ...(parsedIdParts[2] === undefined ? {} : { unit: parsedIdParts[2] }) }
}

/** Validate the stable Provider/Entry relationship without requiring semantic annotation. */
export function validateEcosystemEntryIdentity(id: string, type: ComponentType, provider: string, callable: boolean, mechanismRole?: MechanismName): void {
  parseIdentity(id, type, provider, callable, mechanismRole)
}

/** Verify runtime contributions without conflating them with model-callable tools. */
export function parseMechanismRole(value: unknown, type: ComponentType, callable: boolean): MechanismName | undefined {
  if (value === undefined) return undefined
  if (type !== 'dsh-plugin' || callable || !mechanismNames.includes(value as MechanismName)) throw new Error('invalid non-callable DSH mechanism role')
  return value as MechanismName
}

/** Strictly parse one reviewed, normalized ecosystem Entry. */
export function parseEcosystemEntry(raw: unknown, label = 'ecosystem entry'): EcosystemEntry {
  const source = object(raw, label)
  exactKeys(source, ['schema_version', 'taxonomy_version', 'id', 'type', 'provider', 'name', 'source_name', 'source_ref', 'license', 'description', 'aliases', 'tags', 'callable', 'mechanism_role', 'capabilities', 'support'], label)
  if (source.schema_version !== 1) throw new Error(`${label}.schema_version must be 1`)
  if (source.taxonomy_version !== 1) throw new Error(`${label}.taxonomy_version must be 1`)
  const type = text(source.type, `${label}.type`) as ComponentType
  if (!ENTRY_TYPES.has(type)) throw new Error(`${label}.type is unsupported`)
  if (typeof source.callable !== 'boolean') throw new Error(`${label}.callable must be boolean`)
  const id = text(source.id, `${label}.id`)
  const provider = text(source.provider, `${label}.provider`)
  const mechanismRole = parseMechanismRole(source.mechanism_role, type, source.callable)
  parseIdentity(id, type, provider, source.callable, mechanismRole)
  if (!Array.isArray(source.capabilities)) throw new Error(`${label}.capabilities must be an array`)
  const capabilities = source.capabilities.map((item, index) => parseCapability(item, `${label}.capabilities[${index}]`))
  if (new Set(capabilities.map(item => item.task)).size !== capabilities.length) throw new Error(`${label}.capabilities contains duplicate tasks`)
  if (!source.callable && !mechanismRole && capabilities.length > 0) throw new Error(`${label}.capabilities must be empty when callable is false`)
  if (mechanismRole && capabilities.length === 0) throw new Error(`${label}.capabilities must contain a source-supported runtime capability`)
  if (source.callable && capabilities.length === 0) throw new Error(`${label}.capabilities must contain at least one capability when callable is true`)
  const sourceRef = nullableReference(source.source_ref, `${label}.source_ref`)
  if (sourceRef === undefined) throw new Error(`${label}.source_ref must not be null`)
  const aliases = stringList(source.aliases, `${label}.aliases`)
  const tags = stringList(source.tags, `${label}.tags`, { slugs: true })
  const license = source.license === null ? undefined : text(source.license, `${label}.license`)
  if (license !== undefined && (license.length > 128 || /[\0\r\n]/.test(license))) throw new Error(`${label}.license must be a short single-line license expression`)
  return {
    schemaVersion: 1,
    taxonomyVersion: 1,
    id,
    type,
    provider,
    name: text(source.name, `${label}.name`),
    sourceName: text(source.source_name, `${label}.source_name`),
    sourceRef,
    ...(license === undefined ? {} : { license }),
    description: text(source.description, `${label}.description`),
    aliases,
    tags,
    callable: source.callable,
    ...(mechanismRole === undefined ? {} : { mechanismRole }),
    capabilities,
    ...(source.support === undefined ? {} : { support: parseEntrySupportReferences(source.support) }),
  }
}

export function parseEcosystemTaxonomy(raw: unknown, label = 'ecosystem taxonomy'): EcosystemTaxonomy {
  const source = object(raw, label)
  exactKeys(source, ['version', 'domains'], label)
  if (source.version !== 1) throw new Error(`${label}.version must be 1`)
  return {
    version: 1,
    domains: stringList(source.domains, `${label}.domains`, { slugs: true, nonEmpty: true }),
  }
}

export function ecosystemEntryRelativePath(entry: EcosystemEntry): string {
  const identity = parseIdentity(entry.id, entry.type, entry.provider, entry.callable, entry.mechanismRole)
  const providerDirectory = `${identity.owner}__${identity.providerName}`
  const parts = [entry.type, providerDirectory, ...(identity.unit === undefined ? [] : [identity.unit]), 'entry.json']
  for (const part of parts) if (part.length > 255 || part.endsWith('.') || WINDOWS_RESERVED.test(part)) throw new Error(`entry has an unsafe path segment: ${part}`)
  return join(...parts)
}

/** Share directory/bulk uniqueness rules. CLI package variants keep their original command name. */
export function validateEcosystemEntrySet(entries: readonly EcosystemEntry[]): void {
  const ids = new Set<string>()
  const paths = new Set<string>()
  const names = new Set<string>()
  for (const entry of entries) {
    if (ids.has(entry.id)) throw new Error(`ecosystem contains duplicate entry id: ${entry.id}`)
    ids.add(entry.id)
    const path = ecosystemEntryRelativePath(entry).toLowerCase()
    if (paths.has(path)) throw new Error(`ecosystem contains a case-insensitive path collision: ${path}`)
    paths.add(path)
    // CLI variants must point to different package declarations; MCP tool names
    // still remain unique within their Provider.
    const name = `${entry.provider}\0${entry.sourceName}${entry.type === 'cli' ? `\0${entry.sourceRef}` : ''}`
    if (names.has(name)) throw new Error(`ecosystem contains duplicate source_name for ${entry.provider}: ${entry.sourceName}`)
    names.add(name)
  }
}

async function collectEntryFiles(directory: string): Promise<string[]> {
  const info = await lstat(directory)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`ecosystem path must be a real directory: ${directory}`)
  const result: string[] = []
  const pending = [directory]
  while (pending.length > 0) {
    const directories = pending.splice(0, 32)
    const batches = await Promise.all(directories.map(async current => {
      const children = await readdir(current, { withFileTypes: true })
      return children.map(child => ({ child, path: join(current, child.name) }))
    }))
    for (const { child, path } of batches.flat()) {
      if (child.isSymbolicLink()) throw new Error(`ecosystem entries cannot contain symlinks: ${path}`)
      if (child.isDirectory()) pending.push(path)
      else if (child.isFile() && child.name === 'entry.json') result.push(path)
      else throw new Error(`unexpected ecosystem entry path: ${path}`)
    }
  }
  return result.sort()
}

export function defaultEcosystemDirectory(): string {
  return repoPath('semanticsEntriesJsonl')
}

export function defaultTaxonomyPath(): string {
  return repoPath('semanticsTaxonomy')
}

export async function loadEcosystemTaxonomy(path = defaultTaxonomyPath()): Promise<EcosystemTaxonomy> {
  return parseEcosystemTaxonomy(JSON.parse(await readFile(path, 'utf8')), relative(process.cwd(), path) || path)
}

/** Load reviewed entries from entries.jsonl (default) or a directory of per-entry entry.json files. */
export async function loadEcosystemEntries(directory = defaultEcosystemDirectory(), taxonomyPath = defaultTaxonomyPath()): Promise<EcosystemEntry[]> {
  const root = resolve(directory)
  void taxonomyPath
  let info
  try {
    info = await lstat(root)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  if (info.isSymbolicLink()) throw new Error(`ecosystem path must not be a symlink: ${root}`)
  const entries: EcosystemEntry[] = []
  if (info.isFile()) {
    const content = await readFile(root, 'utf8')
    for (const [lineNo, rawLine] of content.split(/\r?\n/).entries()) {
      if (!rawLine.trim()) continue
      let raw: unknown
      try { raw = JSON.parse(rawLine) } catch (error) { throw new Error(`${root}:${lineNo + 1} is not valid JSON`, { cause: error }) }
      entries.push(parseEcosystemEntry(raw, `${root}:${lineNo + 1}`))
    }
    validateEcosystemEntrySet(entries)
    return entries.sort((left, right) => left.id.localeCompare(right.id))
  }
  const files = await collectEntryFiles(root)
  for (let index = 0; index < files.length; index += 32) {
    entries.push(...await Promise.all(files.slice(index, index + 32).map(async file => {
      const relativePath = relative(root, resolve(file))
      if (relativePath === '..' || relativePath.startsWith(`..${sep}`)) throw new Error(`ecosystem entry escapes root: ${file}`)
      let raw: unknown
      try {
        raw = JSON.parse(await readFile(file, 'utf8'))
      } catch (error) {
        throw new Error(`${relativePath} is not valid JSON`, { cause: error })
      }
      const entry = parseEcosystemEntry(raw, relativePath)
      const expected = ecosystemEntryRelativePath(entry)
      if (relativePath !== expected) throw new Error(`${relativePath} must match entry identity path ${expected}`)
      return entry
    })))
  }
  validateEcosystemEntrySet(entries)
  return entries.sort((left, right) => left.id.localeCompare(right.id))
}

function semanticLabel(value: SemanticDataType): string {
  return value.format === undefined ? value.type : `${value.type}:${value.format}`
}

/** Build one compact search document per capability, or one Entry document when no capability exists. */
export function buildEcosystemSearchIndex(entries: readonly EcosystemEntry[]): EcosystemSearchDocument[] {
  const documents: EcosystemSearchDocument[] = []
  for (const entry of [...entries].sort((left, right) => left.id.localeCompare(right.id))) {
    const capabilities: Array<EcosystemCapability | undefined> = entry.capabilities.length === 0 ? [undefined] : entry.capabilities
    for (const capability of capabilities) {
      const tags = [...entry.tags]
      const inputs = (capability?.inputs ?? []).map(semanticLabel)
      const outputs = (capability?.outputs ?? []).map(semanticLabel)
      const dataSources = capability?.dataSources ?? []
      const searchParts = [entry.id, entry.provider, entry.name, entry.sourceName, entry.description, ...(entry.license === undefined ? [] : [entry.license]), ...entry.aliases, ...tags]
      if (capability !== undefined) searchParts.push(capability.domain, capability.subdomain, capability.task, ...inputs, ...outputs, ...dataSources)
      documents.push({
        id: capability === undefined ? entry.id : `${entry.id}#${capability.task}`,
        entryId: entry.id,
        ...(capability === undefined ? {} : { capabilityId: capability.task }),
        type: entry.type,
        provider: entry.provider,
        ...(entry.license === undefined ? {} : { license: entry.license }),
        name: entry.name,
        description: entry.description,
        aliases: [...entry.aliases],
        tags,
        callable: entry.callable,
        ...(capability === undefined ? {} : { domain: capability.domain, subdomain: capability.subdomain, task: capability.task }),
        inputs,
        outputs,
        dataSources: [...dataSources],
        searchText: [...new Set(searchParts.map(value => value.toLowerCase()))].join(' '),
      })
    }
  }
  return documents.sort((left, right) => left.id.localeCompare(right.id))
}

/** Small deterministic keyword baseline over reviewed static search documents. */
export function searchEcosystemDocuments(documents: readonly EcosystemSearchDocument[], query: string, githubSignals: ReadonlyMap<string, GithubRepositorySignal> = new Map()): EcosystemSearchHit[] {
  const normalized = query.trim().toLowerCase()
  if (normalized === '') throw new Error('ecosystem search query must not be empty')
  const tokens = [...new Set(normalized.split(/\s+/).filter(Boolean))]
  const hits: EcosystemSearchHit[] = []
  for (const document of documents) {
    if (!tokens.every(token => document.searchText.includes(token))) continue
    const matched = [
      ...(document.task === normalized ? ['task'] : []),
      ...(document.domain === normalized ? ['domain'] : []),
      ...(document.subdomain === normalized ? ['subdomain'] : []),
      ...(document.inputs.includes(normalized) ? ['input'] : []),
      ...(document.outputs.includes(normalized) ? ['output'] : []),
      ...(document.dataSources.includes(normalized) ? ['data_source'] : []),
      ...(document.license?.toLowerCase() === normalized ? ['license'] : []),
      ...(document.tags.includes(normalized) ? ['tag'] : []),
      ...(document.name.toLowerCase().includes(normalized) ? ['name'] : []),
      ...(document.description.toLowerCase().includes(normalized) ? ['description'] : []),
    ]
    const score = tokens.length
      + (document.id.toLowerCase() === normalized ? 100 : 0)
      + (document.task === normalized ? 80 : 0)
      + (document.inputs.includes(normalized) || document.outputs.includes(normalized) ? 60 : 0)
      + (document.dataSources.includes(normalized) ? 50 : 0)
      + (document.license?.toLowerCase() === normalized ? 30 : 0)
      + (document.name.toLowerCase().includes(normalized) ? 30 : 0)
      + (document.description.toLowerCase().includes(normalized) ? 10 : 0)
    const github = githubSignals.get(document.provider)
    hits.push({ document, score, matched: [...new Set(matched)], ...(github === undefined ? {} : { github }) })
  }
  return hits.sort((left, right) => right.score - left.score || (right.github?.stars ?? -1) - (left.github?.stars ?? -1) || left.document.id.localeCompare(right.document.id))
}

/** Write a deterministic JSONL index for static search consumers. */
export async function writeEcosystemSearchIndex(entries: readonly EcosystemEntry[], output: string): Promise<void> {
  const resolved = resolve(output)
  await mkdir(dirname(resolved), { recursive: true })
  const content = buildEcosystemSearchIndex(entries).map(stableJsonLine).join('\n')
  await writeFile(resolved, content === '' ? '' : `${content}\n`, 'utf8')
}
