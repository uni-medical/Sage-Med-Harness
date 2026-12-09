import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {canonicalPinnedSourceReference} from '../../../core/catalog/pinned-source-reference.js'
import type { ComponentType } from '../../../core/catalog/marketplace-types.js'
import type { MechanismName } from '../../../commands/create/entry-harness.js'
import { buildTypeSpecificEcosystemPrompt } from './prompts/index.js'
import { buildMcpBranchContextSelectionPrompt as buildMcpBranchContextSelectionPromptText, buildMcpBranchExtractionPrompt, buildMcpHeaderExtractionPrompt, groupedMcpFacts } from './prompts/mcp.js'
import type { EcosystemPromptMaterial } from './prompts/types.js'
import { assertPlannedDescription, curateSemanticFormats } from './ecosystem-semantic-quality.js'
import { repoPath } from '../../../core/shared/paths.js'
import {
  parseEcosystemEntry, parseMechanismRole,
  validateEcosystemEntryIdentity,
  type EcosystemEntry,
  type EcosystemTaxonomy,
} from './ecosystem-entry.js'

const TYPES = new Set<ComponentType>(['mcp', 'cli', 'skill', 'dsh-plugin'])
const FACT_KINDS = new Set<EcosystemFactKind>(['metadata', 'documentation', 'source-code', 'runtime-observation'])
const SAFE_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:/#@~-]{0,511}$/
const DISCOVERY_TAG = /^[a-z0-9][a-z0-9._-]{0,127}$/
const MAX_FACT_BYTES = 131_072
const MAX_TOTAL_FACT_BYTES = 524_288
const SUPPORT_FIELDS = new Set([
  'name', 'description', 'aliases', 'tags', 'callable',
  'domain', 'subdomain', 'task', 'inputs', 'outputs', 'database',
])

export interface EcosystemUnitInventory {
  schemaVersion: 1
  source: { repository: string; revision: string }
  type: ComponentType
  provider: string
  suggestedId: string
  sourceName: string
  license?: string
  callable: boolean
  mechanismRole?: MechanismName
  inputSchemaRef?: string
  outputSchemaRef?: string
  facts: Array<{ kind?: EcosystemFactKind; source: string; locator?: string; supports: string[]; content: string }>
}

export type EcosystemFactKind = 'metadata' | 'documentation' | 'source-code' | 'runtime-observation'

export interface EcosystemContextAssessment {
  status: 'ready' | 'needs-enrichment'
  factKinds: Record<EcosystemFactKind, number>
  missingCoreSupport: string[]
  recommendedSupplementFields: string[]
  recommendation: string
}

/** Convert the internal inventory representation to its public snake_case JSON contract. */
export function ecosystemUnitInventoryJson(inventory: EcosystemUnitInventory): unknown {
  return {
    schema_version: inventory.schemaVersion,
    source: inventory.source,
    type: inventory.type,
    provider: inventory.provider,
    suggested_id: inventory.suggestedId,
    source_name: inventory.sourceName,
    license: inventory.license ?? null,
    callable: inventory.callable,
    ...(inventory.mechanismRole === undefined ? {} : { mechanism_role: inventory.mechanismRole }),
    input_schema_ref: inventory.inputSchemaRef ?? null,
    output_schema_ref: inventory.outputSchemaRef ?? null,
    facts: inventory.facts.map(fact => ({ ...(fact.kind === undefined ? {} : { kind: fact.kind }), ...fact })),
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

/** Normalize common manifest-shaped license values before they reach Entry output. */
function normalizeLicense(value: unknown, label: string): string | undefined {
  if (value === null || value === undefined) return undefined
  const raw = text(value, label)
  const textLicense = raw.match(/^\{\s*text\s*=\s*["']([^"']+)["']\s*\}$/)?.[1]
  if (textLicense !== undefined) return textLicense.trim()
  if (/^\{\s*file\s*=\s*["'][^"']+["']\s*\}$/.test(raw)) return undefined
  return raw
}

function reference(value: unknown, label: string): string {
  const result = text(value, label)
  if (!SAFE_REFERENCE.test(result) || result.includes('..') || result.includes('\\')) throw new Error(`${label} must be a safe source reference`)
  return result
}

function optionalReference(value: unknown, label: string): string | undefined {
  return value === null || value === undefined ? undefined : reference(value, label)
}

/** Parse the source-specific adapters' common handoff without executing upstream code. */
export function parseEcosystemUnitInventory(raw: unknown, label = 'ecosystem unit inventory'): EcosystemUnitInventory {
  const source = object(raw, label)
  exactKeys(source, ['schema_version', 'source', 'type', 'provider', 'suggested_id', 'source_name', 'license', 'callable', 'mechanism_role', 'input_schema_ref', 'output_schema_ref', 'facts'], label)
  if (source.schema_version !== 1) throw new Error(`${label}.schema_version must be 1`)
  const sourceIdentity = object(source.source, `${label}.source`)
  exactKeys(sourceIdentity, ['repository', 'revision'], `${label}.source`)
  const repository = text(sourceIdentity.repository, `${label}.source.repository`)
  let repositoryUrl: URL
  try {
    repositoryUrl = new URL(repository)
  } catch (error) {
    throw new Error(`${label}.source.repository must be an absolute URL`, { cause: error })
  }
  if (repositoryUrl.protocol !== 'https:' || repositoryUrl.username !== '' || repositoryUrl.password !== '') throw new Error(`${label}.source.repository must be a credential-free HTTPS URL`)
  const revision = text(sourceIdentity.revision, `${label}.source.revision`)
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error(`${label}.source.revision must be a full immutable Git revision`)
  const type = text(source.type, `${label}.type`) as ComponentType
  if (!TYPES.has(type)) throw new Error(`${label}.type is unsupported`)
  if (typeof source.callable !== 'boolean') throw new Error(`${label}.callable must be boolean`)
  if (!Array.isArray(source.facts) || source.facts.length === 0) throw new Error(`${label}.facts must be a non-empty array`)
  let totalBytes = 0
  const factSources = new Set<string>()
  const facts = source.facts.map((item, index) => {
    const fact = object(item, `${label}.facts[${index}]`)
    exactKeys(fact, ['kind', 'source', 'locator', 'supports', 'content'], `${label}.facts[${index}]`)
    const kind = fact.kind === undefined ? undefined : text(fact.kind, `${label}.facts[${index}].kind`) as EcosystemFactKind
    if (kind !== undefined && !FACT_KINDS.has(kind)) throw new Error(`${label}.facts[${index}].kind is unsupported`)
    const factSource = typeof fact.source === 'string' && fact.source.includes('%')
      && canonicalPinnedSourceReference(fact.source, repository, revision)
      ? fact.source : reference(fact.source, `${label}.facts[${index}].source`)
    if (factSources.has(factSource)) throw new Error(`${label}.facts contains duplicate source reference: ${factSource}`)
    factSources.add(factSource)
    const content = text(fact.content, `${label}.facts[${index}].content`)
    const bytes = Buffer.byteLength(content)
    if (bytes > MAX_FACT_BYTES) throw new Error(`${label}.facts[${index}].content is too large`)
    totalBytes += bytes
    const locator = fact.locator === undefined ? undefined : text(fact.locator, `${label}.facts[${index}].locator`)
    if (!Array.isArray(fact.supports) || fact.supports.length === 0) throw new Error(`${label}.facts[${index}].supports must be a non-empty array`)
    const supports = fact.supports.map((value, supportIndex) => text(value, `${label}.facts[${index}].supports[${supportIndex}]`))
    if (new Set(supports).size !== supports.length) throw new Error(`${label}.facts[${index}].supports must contain unique values`)
    for (const field of supports) if (!SUPPORT_FIELDS.has(field)) throw new Error(`${label}.facts[${index}].supports contains unsupported field ${field}`)
    return { ...(kind === undefined ? {} : { kind }), source: factSource, ...(locator === undefined ? {} : { locator }), supports, content }
  })
  if (totalBytes > MAX_TOTAL_FACT_BYTES) throw new Error(`${label}.facts are too large in total`)
  const inputSchemaRef = optionalReference(source.input_schema_ref, `${label}.input_schema_ref`)
  const outputSchemaRef = optionalReference(source.output_schema_ref, `${label}.output_schema_ref`)
  const provider = text(source.provider, `${label}.provider`)
  const suggestedId = text(source.suggested_id, `${label}.suggested_id`)
  const sourceName = text(source.source_name, `${label}.source_name`)
  const license = normalizeLicense(source.license, `${label}.license`)
  if (license !== undefined && (license.length > 128 || /[\0\r\n]/.test(license))) throw new Error(`${label}.license must be a short single-line license expression`)
  const mechanismRole = parseMechanismRole(source.mechanism_role, type, source.callable)
  validateEcosystemEntryIdentity(suggestedId, type, provider, source.callable, mechanismRole)
  return {
    schemaVersion: 1,
    source: { repository: repositoryUrl.toString(), revision },
    type,
    provider,
    suggestedId,
    sourceName,
    ...(license === undefined ? {} : { license }),
    callable: source.callable,
    ...(mechanismRole === undefined ? {} : { mechanismRole }),
    ...(inputSchemaRef === undefined ? {} : { inputSchemaRef }),
    ...(outputSchemaRef === undefined ? {} : { outputSchemaRef }),
    facts,
  }
}

/** Identify hard source gaps before spending a model call. Semantic fields are model outputs, not prerequisites. */
export function assessEcosystemInventoryContext(inventory: EcosystemUnitInventory): EcosystemContextAssessment {
  const factKinds: Record<EcosystemFactKind, number> = { metadata: 0, documentation: 0, 'source-code': 0, 'runtime-observation': 0 }
  const supported = new Set<string>()
  for (const fact of inventory.facts) {
    factKinds[fact.kind ?? 'metadata'] += 1
    for (const field of fact.supports) supported.add(field)
  }
  const required = ['name', 'callable']
  const missingCoreSupport = required.filter(field => !supported.has(field))
  const recommendedSupplementFields = inventory.callable || inventory.mechanismRole
    ? ['description', 'domain', 'subdomain', 'task', 'inputs', 'outputs', 'database'].filter(field => !supported.has(field))
    : []
  const status = missingCoreSupport.length === 0 ? 'ready' as const : 'needs-enrichment' as const
  return {
    status,
    factKinds,
    missingCoreSupport,
    recommendedSupplementFields,
    recommendation: status === 'ready'
      ? 'Use the supplied tool-local facts. Extract missing semantic fields only when supported by the supplied name, description, schemas, or facts; otherwise leave optional arrays empty.'
      : 'The source-specific adapter must add focused documentation or source-code facts for the missing fields before extraction.',
  }
}

export async function loadEcosystemUnitInventory(path: string): Promise<EcosystemUnitInventory> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    throw new Error(`${path} is not valid inventory JSON`, { cause: error })
  }
  return parseEcosystemUnitInventory(raw, path)
}

export function defaultEcosystemEntrySchemaPath(): string {
  return repoPath('entrySchema')
}

export async function loadEcosystemEntrySchema(path = defaultEcosystemEntrySchemaPath()): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown
  } catch (error) {
    throw new Error(`${path} is not valid Entry Schema JSON`, { cause: error })
  }
}

interface PreprocessedMcpToolShape {
  tool: string
  expectedTaskBranchCapabilities: number
  capabilityRequirement: { mode: 'exact-task-branches' | 'minimum-one'; count: number }
  taskBranchValues: string[]
  descriptors: Array<{ source: string; required: string[]; enumParameters: Array<{ name: string; role: 'task-branches' | 'parameter-choices'; values: string[] }> }>
}

function preprocessedMcpToolShape(inventory: EcosystemUnitInventory): PreprocessedMcpToolShape {
  const descriptors: Array<{ source: string; required: string[]; enumParameters: Array<{ name: string; role: 'task-branches' | 'parameter-choices'; values: string[] }> }> = []
  const taskBranchValues: string[] = []
  for (const fact of inventory.facts) {
    let raw: unknown
    try {
      raw = JSON.parse(fact.content)
    } catch {
      continue
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const inputSchema = (raw as Record<string, unknown>).inputSchema
    if (inputSchema === null || typeof inputSchema !== 'object' || Array.isArray(inputSchema)) continue
    const schema = inputSchema as Record<string, unknown>
    const required = Array.isArray(schema.required)
      ? schema.required.filter((value): value is string => typeof value === 'string').sort()
      : []
    const properties = schema.properties
    const enumParameters: Array<{ name: string; role: 'task-branches' | 'parameter-choices'; values: string[] }> = []
    if (properties !== null && typeof properties === 'object' && !Array.isArray(properties)) {
      for (const [name, value] of Object.entries(properties as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right))) {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
        const choices = (value as Record<string, unknown>).enum
        if (!Array.isArray(choices) || choices.length === 0 || choices.length > 64 || choices.some(choice => typeof choice !== 'string')) continue
        const role = required.includes(name) && /^(?:action|command|entity|operation|resource|task)$/.test(name) ? 'task-branches' : 'parameter-choices'
        const values = (choices as string[]).filter(choice => role !== 'task-branches' || choice !== 'all')
        if (values.length === 0) continue
        if (role === 'task-branches') {
          taskBranchValues.push(...values)
        }
        enumParameters.push({ name, role, values })
      }
    }
    descriptors.push({ source: fact.source, required, enumParameters })
  }
  const uniqueTaskBranchValues = [...new Set(taskBranchValues)].sort()
  const expectedTaskBranchCapabilities = uniqueTaskBranchValues.length
  const capabilityRequirement = expectedTaskBranchCapabilities > 0
    ? { mode: 'exact-task-branches' as const, count: expectedTaskBranchCapabilities }
    : { mode: 'minimum-one' as const, count: 1 }
  return { tool: inventory.sourceName, expectedTaskBranchCapabilities, capabilityRequirement, taskBranchValues: uniqueTaskBranchValues, descriptors }
}

/** Return only explicit required task branches already present in the Tool's input schema. */
export function mcpTaskBranchValues(inventory: EcosystemUnitInventory): string[] {
  return inventory.type === 'mcp' ? preprocessedMcpToolShape(inventory).taskBranchValues : []
}

function ecosystemPromptMaterial(inventory: EcosystemUnitInventory, parsedTaxonomy: EcosystemTaxonomy, entrySchema: unknown): EcosystemPromptMaterial {
  return {
    immutableFields: { id: inventory.suggestedId, type: inventory.type, provider: inventory.provider, source_name: inventory.sourceName, source_ref: inventorySourceRef(inventory), license: inventory.license ?? null, callable: inventory.callable },
    pinnedSource: inventory.source,
    taxonomy: { version: parsedTaxonomy.version, domains: parsedTaxonomy.domains },
    entrySchema,
    ...(inventory.mechanismRole === undefined ? {} : { mechanismRole: inventory.mechanismRole }),
    facts: inventory.facts.map(fact => ({
      source: fact.source,
      ...(fact.locator === undefined ? {} : { locator: fact.locator }),
      ...(fact.kind === undefined ? {} : { kind: fact.kind }),
      supports: fact.supports,
      content: fact.content,
    })),
    ...(inventory.type === 'mcp' ? { preprocessedInput: preprocessedMcpToolShape(inventory) } : {}),
  }
}

export interface McpCompoundExtractionPlan {
  headerPrompt: string
  branches: Array<{ branch: string; prompt: string }>
}

export interface McpBranchContextSelection {
  status: 'ready' | 'need-files'
  requests: Array<{ path: string; searchTerms: string[] }>
}

/** Reduce a repository index to files named by, adjacent to, or directly referenced from one branch's current facts. */
export function mcpBranchContextFiles(inventory: EcosystemUnitInventory, branch: string, files: Array<{ path: string; kind: string; bytes: number }>): Array<{ path: string; kind: string; bytes: number }> {
  const grouped = groupedMcpFacts(inventory.facts)
  const branchFacts = grouped.taskBranchFacts.find(item => item.branch === branch)?.facts ?? []
  const exactPaths = new Set<string>()
  const prefixes = new Set<string>()
  for (const value of branchFacts) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    const fact = value as Record<string, unknown>
    if (typeof fact.locator === 'string') {
      const path = fact.locator.replace(/:\d+$/, '').replaceAll('\\', '/')
      exactPaths.add(path)
      const slash = path.lastIndexOf('/')
      if (slash > 0) prefixes.add(path.slice(0, slash + 1))
    }
    if (typeof fact.content !== 'string') continue
    for (const match of fact.content.matchAll(/\bcrate::([A-Za-z0-9_]+(?:::[A-Za-z0-9_]+)+)/g)) {
      const parts = match[1]!.split('::')
      if (parts.length > 1) prefixes.add(`src/${parts.slice(0, -1).join('/')}`)
    }
  }
  const branchToken = branch.toLowerCase().replace(/[^a-z0-9]+/g, '')
  const selected = files.filter(file => {
    const normalizedPath = file.path.toLowerCase().replace(/[^a-z0-9]+/g, '')
    return exactPaths.has(file.path)
      || [...prefixes].some(prefix => file.path.startsWith(prefix))
      || (branchToken !== '' && normalizedPath.includes(branchToken))
  })
  if (selected.length > 0) return selected.slice(0, 256)
  return files.filter(file => file.kind === 'source-code' && file.path.startsWith('src/')).slice(0, 256)
}

/** Build a branch-scoped request prompt from the current facts and a bounded pinned file index. */
export function buildMcpBranchContextSelectionPrompt(inventory: EcosystemUnitInventory, branch: string, files: Array<{ path: string; kind: string; bytes: number }>): string {
  const branches = mcpTaskBranchValues(inventory)
  if (!branches.includes(branch)) throw new Error(`unknown compound MCP branch: ${branch}`)
  const grouped = groupedMcpFacts(inventory.facts)
  const branchFacts = grouped.taskBranchFacts.find(item => item.branch === branch)?.facts ?? []
  return buildMcpBranchContextSelectionPromptText(branch, grouped.toolFacts, branchFacts, files)
}

/** Validate the model's bounded source-file selection before reading any repository content. */
export function parseMcpBranchContextSelectionResponse(response: string, files: Array<{ path: string }>): McpBranchContextSelection {
  const raw = responseObject(response, 'compound MCP context selection response')
  exactKeys(raw, ['status', 'requests'], 'compound MCP context selection response')
  if (raw.status !== 'ready' && raw.status !== 'need-files') throw new Error('compound MCP context selection response.status must be ready or need-files')
  if (!Array.isArray(raw.requests)) throw new Error('compound MCP context selection response.requests must be an array')
  const expectedCount = raw.status === 'ready' ? 0 : 1
  if (raw.requests.length !== expectedCount) throw new Error(`compound MCP context selection response.requests must contain exactly ${expectedCount} item${expectedCount === 1 ? '' : 's'}`)
  const indexed = new Set(files.map(file => file.path))
  const requests = raw.requests.map((item, index) => {
    const request = object(item, `compound MCP context selection response.requests[${index}]`)
    exactKeys(request, ['path', 'search_terms'], `compound MCP context selection response.requests[${index}]`)
    const path = text(request.path, `compound MCP context selection response.requests[${index}].path`).replaceAll('\\', '/')
    if (!indexed.has(path)) throw new Error(`compound MCP context selection requested a path outside FILE_INDEX: ${path}`)
    if (!Array.isArray(request.search_terms) || request.search_terms.length < 1 || request.search_terms.length > 6) throw new Error(`compound MCP context selection response.requests[${index}].search_terms must contain one to six items`)
    const searchTerms = request.search_terms.map((term, termIndex) => {
      const selected = text(term, `compound MCP context selection response.requests[${index}].search_terms[${termIndex}]`)
      if (selected.length > 120 || /[\0\r\n]/.test(selected)) throw new Error('compound MCP context selection search terms must be short single-line text')
      return selected
    })
    if (new Set(searchTerms.map(term => term.toLowerCase())).size !== searchTerms.length) throw new Error('compound MCP context selection search terms must be unique')
    return { path, searchTerms }
  })
  return { status: raw.status, requests }
}

/** Append only already-bounded source facts through the normal Inventory parser. */
export function appendEcosystemInventoryFacts(inventory: EcosystemUnitInventory, facts: EcosystemUnitInventory['facts']): EcosystemUnitInventory {
  return parseEcosystemUnitInventory({
    ...(ecosystemUnitInventoryJson(inventory) as Record<string, unknown>),
    facts: [...inventory.facts, ...facts],
  }, 'ecosystem inventory with requested context')
}

/** Split only explicit multi-branch MCP Tools into one header stage and isolated branch stages. */
export function buildMcpCompoundExtractionPlan(inventory: EcosystemUnitInventory, taxonomy: EcosystemTaxonomy, entrySchema: unknown): McpCompoundExtractionPlan | undefined {
  const contextAssessment = assessEcosystemInventoryContext(inventory)
  if (contextAssessment.status === 'needs-enrichment') throw new Error(`inventory needs focused enrichment for: ${contextAssessment.missingCoreSupport.join(', ')}`)
  const branches = mcpTaskBranchValues(inventory)
  if (branches.length < 2) return undefined
  const material = ecosystemPromptMaterial(inventory, taxonomy, entrySchema)
  const grouped = groupedMcpFacts(material.facts)
  const factsByBranch = new Map(grouped.taskBranchFacts.map(item => [item.branch, item.facts]))
  return {
    headerPrompt: buildMcpHeaderExtractionPrompt(material, grouped.toolFacts),
    branches: branches.map(branch => ({ branch, prompt: buildMcpBranchExtractionPrompt(material, branch, grouped.toolFacts, factsByBranch.get(branch) ?? []) })),
  }
}

/** Select one complete component-specific prompt; callers choose the LLM and JSON mode. */
export function buildEcosystemExtractionPrompt(inventory: EcosystemUnitInventory, parsedTaxonomy: EcosystemTaxonomy, entrySchema: unknown): string {
  const contextAssessment = assessEcosystemInventoryContext(inventory)
  if (contextAssessment.status === 'needs-enrichment') throw new Error(`inventory needs focused enrichment for: ${contextAssessment.missingCoreSupport.join(', ')}`)
  return buildTypeSpecificEcosystemPrompt(inventory.type, ecosystemPromptMaterial(inventory, parsedTaxonomy, entrySchema))
}

function normalizeDiscoveryTag(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
  if (!DISCOVERY_TAG.test(normalized)) return undefined
  return normalized
}

function normalizeOpenSlug(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
  return DISCOVERY_TAG.test(normalized) ? normalized : undefined
}

function postprocessDatabase(capability: Record<string, unknown>): void {
  if (!Array.isArray(capability.database)) return
  // Database names are source facts, not structural noise. Only normalize,
  // deduplicate and discard values that cannot be represented as discovery slugs.
  capability.database = [...new Set(capability.database.map(normalizeOpenSlug).filter((value): value is string => value !== undefined))].sort()
}

function postprocessTagField(owner: Record<string, unknown>): void {
  if (!Array.isArray(owner.tags)) return
  owner.tags = [...new Set(owner.tags.map(normalizeDiscoveryTag).filter((tag): tag is string => tag !== undefined))].sort().slice(0, 6)
}

/** Apply bounded discovery-only cleanup. */
function postprocessExtractionCandidate(raw: unknown): unknown {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const entry = raw as Record<string, unknown>
  if (Array.isArray(entry.capabilities)) {
    for (const value of entry.capabilities) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
      const capability = value as Record<string, unknown>
      postprocessDatabase(capability)
    }
  }
  postprocessTagField(entry)
  return entry
}

function inventorySourceRef(inventory: EcosystemUnitInventory): string {
  const sourceRef = inventory.facts[0]?.source
  if (sourceRef === undefined) throw new Error('inventory must contain a source fact for source_ref')
  return sourceRef
}

/** Expand the small model-owned annotation into the complete immutable Entry contract. */
function expandModelAnnotation(raw: Record<string, unknown>, inventory: EcosystemUnitInventory): Record<string, unknown> {
  exactKeys(raw, ['name', 'description', 'tags', 'capabilities'], 'LLM annotation')
  if (!Array.isArray(raw.tags)) throw new Error('LLM annotation.tags must be an array')
  if (!Array.isArray(raw.capabilities)) throw new Error('LLM annotation.capabilities must be an array')
  const capabilities = raw.capabilities.map((value, index) => {
    const capability = object(value, `LLM annotation.capabilities[${index}]`)
    exactKeys(capability, ['domain', 'subdomain', 'task', 'inputs', 'outputs', 'database'], `LLM annotation.capabilities[${index}]`)
    if (!Array.isArray(capability.inputs) || !Array.isArray(capability.outputs) || !Array.isArray(capability.database)) throw new Error(`LLM annotation.capabilities[${index}] arrays are incomplete`)
    return {
      domain: capability.domain,
      subdomain: capability.subdomain,
      task: capability.task,
      inputs: capability.inputs,
      outputs: capability.outputs,
      database: capability.database,
    }
  })
  return {
    schema_version: 1,
    taxonomy_version: 1,
    id: inventory.suggestedId,
    type: inventory.type,
    provider: inventory.provider,
    name: raw.name,
    source_name: inventory.sourceName,
    source_ref: inventorySourceRef(inventory),
    license: inventory.license ?? null,
    description: raw.description,
    aliases: [],
    tags: raw.tags,
    callable: inventory.callable,
    ...(inventory.mechanismRole === undefined ? {} : { mechanism_role: inventory.mechanismRole }),
    capabilities,
  }
}

export interface McpCompoundHeaderAnnotation {
  name: string
  description: string
  tags: unknown[]
}

export interface McpCompoundBranchAnnotation {
  domain: string
  subdomain: string
  task: string
  inputs: unknown[]
  outputs: unknown[]
  database: unknown[]
}

function responseObject(response: string, label: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(response)
  } catch (error) {
    throw new Error(`${label} must be one raw JSON object without Markdown fences`, { cause: error })
  }
  return object(parsed, label)
}

/** Validate the small Tool-level response before accepting a compound extraction stage. */
export function parseMcpCompoundHeaderResponse(response: string): McpCompoundHeaderAnnotation {
  const raw = responseObject(response, 'compound MCP header response')
  exactKeys(raw, ['name', 'description', 'tags'], 'compound MCP header response')
  if (!Array.isArray(raw.tags)) throw new Error('compound MCP header response.tags must be an array')
  return { name: text(raw.name, 'compound MCP header response.name'), description: text(raw.description, 'compound MCP header response.description'), tags: raw.tags }
}

/** Validate one isolated branch response and bind it to the requested branch. */
export function parseMcpCompoundBranchResponse(response: string, branch: string): McpCompoundBranchAnnotation {
  const raw = responseObject(response, `compound MCP branch ${branch} response`)
  exactKeys(raw, ['domain', 'subdomain', 'task', 'inputs', 'outputs', 'database'], `compound MCP branch ${branch} response`)
  const task = text(raw.task, `compound MCP branch ${branch} response.task`)
  if (task !== branch && !task.startsWith(`${branch}-`)) throw new Error(`compound MCP branch response task must start with ${branch}`)
  for (const field of ['inputs', 'outputs', 'database'] as const) {
    if (!Array.isArray(raw[field])) throw new Error(`compound MCP branch ${branch} response.${field} must be an array`)
  }
  return {
    domain: text(raw.domain, `compound MCP branch ${branch} response.domain`),
    subdomain: text(raw.subdomain, `compound MCP branch ${branch} response.subdomain`),
    task,
    inputs: raw.inputs as unknown[],
    outputs: raw.outputs as unknown[],
    database: raw.database as unknown[],
  }
}

/** Deterministically merge staged model annotations and run the normal complete Entry validation. */
export function mergeMcpCompoundExtractionAnnotations(header: McpCompoundHeaderAnnotation, branches: Array<{ branch: string; annotation: McpCompoundBranchAnnotation }>, inventory: EcosystemUnitInventory, taxonomy: EcosystemTaxonomy): EcosystemEntry {
  const expected = mcpTaskBranchValues(inventory)
  if (expected.length < 2) throw new Error('compound MCP merge requires at least two explicit task branches')
  if (branches.length !== expected.length) throw new Error(`compound MCP merge requires exactly ${expected.length} branch annotations`)
  const byBranch = new Map<string, McpCompoundBranchAnnotation>()
  for (const item of branches) {
    if (!expected.includes(item.branch)) throw new Error(`compound MCP merge received an unexpected branch: ${item.branch}`)
    if (byBranch.has(item.branch)) throw new Error(`compound MCP merge received a duplicate branch: ${item.branch}`)
    byBranch.set(item.branch, item.annotation)
  }
  const capabilities = expected.map(branch => {
    const annotation = byBranch.get(branch)
    if (annotation === undefined) throw new Error(`compound MCP merge is missing branch: ${branch}`)
    return annotation
  })
  return parseEcosystemExtractionResponse(JSON.stringify({ ...header, capabilities }), inventory, taxonomy)
}

/** Parse one model annotation while keeping source-owned identity fields immutable. */
export function parseEcosystemExtractionResponse(response: string, inventory: EcosystemUnitInventory, taxonomy: EcosystemTaxonomy): EcosystemEntry {
  let raw: unknown
  try {
    raw = JSON.parse(response)
  } catch (error) {
    throw new Error('LLM response must be one raw JSON object without Markdown fences', { cause: error })
  }
  const expanded = 'schema_version' in object(raw, 'LLM response') ? raw : expandModelAnnotation(raw as Record<string, unknown>, inventory)
  const parsed = parseEcosystemEntry(postprocessExtractionCandidate(expanded), 'LLM candidate Entry')
  assertPlannedDescription(parsed, inventory.facts)
  const { entry } = curateSemanticFormats(parsed)
  if (entry.id !== inventory.suggestedId) throw new Error('LLM candidate changed suggested_id')
  if (entry.type !== inventory.type) throw new Error('LLM candidate changed type')
  if (entry.provider !== inventory.provider) throw new Error('LLM candidate changed provider')
  if (entry.sourceName !== inventory.sourceName) throw new Error('LLM candidate changed source_name')
  if (entry.license !== inventory.license) throw new Error('LLM candidate changed license')
  if (entry.callable !== inventory.callable) throw new Error('LLM candidate changed callable')
  if (entry.mechanismRole !== inventory.mechanismRole) throw new Error('LLM candidate changed mechanism_role')
  if (entry.sourceRef !== inventorySourceRef(inventory)) throw new Error('LLM candidate changed source_ref')
  if (inventory.type === 'mcp') {
    const shape = preprocessedMcpToolShape(inventory)
    const expected = shape.expectedTaskBranchCapabilities
    if (expected > 0 && entry.capabilities.length !== expected) throw new Error(`LLM candidate must contain exactly ${expected} capabilities for explicit MCP task branches`)
    for (const branch of shape.taskBranchValues) {
      if (!entry.capabilities.some(capability => capability.task === branch || capability.task.startsWith(`${branch}-`))) throw new Error(`LLM candidate is missing the explicit MCP task branch: ${branch}`)
    }
  }
  void taxonomy
  return entry
}
