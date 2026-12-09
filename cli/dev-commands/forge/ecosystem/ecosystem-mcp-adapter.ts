import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { relative, resolve, sep } from 'node:path'
import { ecosystemUnitInventoryJson, parseEcosystemUnitInventory, type EcosystemUnitInventory } from './ecosystem-extract.js'
import { parseMcpToolDescriptors, type McpToolDescriptor } from '../../../core/installer/runtime/mcp.js'
import { stableJson } from '../../../core/shared/stable-json.js'

const REVISION = /^[0-9a-f]{40}$/
const UNIT = /^[a-z0-9][a-z0-9._-]{0,127}$/
const SOURCE_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:/#@~-]{0,511}$/
export const MCP_RUNTIME_BOUNDARY = 'Technical runtime discovery only; not scientific or clinical validation.'

export interface McpToolsListSource {
  schemaVersion: 1
  boundary: string
  source: { repository: string; revision: string; distribution: string }
  capture: { date: string; environment: string; method: string; protocolVersion: string }
  tools: McpToolDescriptor[]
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

function sourceReference(value: string): string {
  if (!SOURCE_REFERENCE.test(value) || value.includes('..') || value.includes('\\')) throw new Error('MCP source reference must be a safe repository-relative path')
  return value
}

/** Parse one immutable technical tools/list observation without treating it as scientific evidence. */
export function parseMcpToolsListSource(raw: unknown, label = 'MCP tools/list source'): McpToolsListSource {
  const root = object(raw, label)
  exactKeys(root, ['schema_version', 'boundary', 'source', 'capture', 'tools'], label)
  if (root.schema_version !== 1) throw new Error(`${label}.schema_version must be 1`)
  const source = object(root.source, `${label}.source`)
  exactKeys(source, ['repository', 'revision', 'distribution'], `${label}.source`)
  const repository = text(source.repository, `${label}.source.repository`)
  let repositoryUrl: URL
  try {
    repositoryUrl = new URL(repository)
  } catch (error) {
    throw new Error(`${label}.source.repository must be an absolute URL`, { cause: error })
  }
  if (repositoryUrl.protocol !== 'https:' || repositoryUrl.username !== '' || repositoryUrl.password !== '') throw new Error(`${label}.source.repository must be a credential-free HTTPS URL`)
  const revision = text(source.revision, `${label}.source.revision`)
  if (!REVISION.test(revision)) throw new Error(`${label}.source.revision must be a full immutable Git revision`)
  const capture = object(root.capture, `${label}.capture`)
  exactKeys(capture, ['date', 'environment', 'method', 'protocol_version'], `${label}.capture`)
  const date = text(capture.date, `${label}.capture.date`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) throw new Error(`${label}.capture.date must be an ISO date`)
  const boundary = text(root.boundary, `${label}.boundary`)
  if (boundary !== MCP_RUNTIME_BOUNDARY) throw new Error(`${label}.boundary must preserve the technical-only validation boundary`)
  return {
    schemaVersion: 1,
    boundary,
    source: {
      repository: repositoryUrl.toString(),
      revision,
      distribution: text(source.distribution, `${label}.source.distribution`),
    },
    capture: {
      date,
      environment: text(capture.environment, `${label}.capture.environment`),
      method: text(capture.method, `${label}.capture.method`),
      protocolVersion: text(capture.protocol_version, `${label}.capture.protocol_version`),
    },
    tools: parseMcpToolDescriptors(root.tools),
  }
}

function unitId(name: string): string {
  const normalized = name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
  if (!UNIT.test(normalized)) throw new Error(`MCP tool name cannot form a safe Entry unit id: ${name}`)
  return normalized
}

/** Convert one MCP tools/list observation into one bounded Inventory per Tool. */
export function adaptMcpToolsListSource(source: McpToolsListSource, provider: string, sourceRefValue: string): EcosystemUnitInventory[] {
  const sourceRef = sourceReference(sourceRefValue)
  const unitIds = new Set<string>()
  return source.tools.map(tool => {
    const unit = unitId(tool.name)
    if (unitIds.has(unit)) throw new Error(`MCP tool names collide after Entry normalization: ${unit}`)
    unitIds.add(unit)
    const factRef = `${sourceRef}#tool.${unit}`
    const supports = [
      'name', 'description', 'callable', 'tags',
      'domain', 'subdomain', 'task', 'inputs', 'database',
      ...(tool.outputSchema === undefined ? [] : ['outputs']),
    ]
    return parseEcosystemUnitInventory({
      schema_version: 1,
      source: { repository: source.source.repository, revision: source.source.revision },
      type: 'mcp',
      provider,
      suggested_id: `${provider}/${unit}`,
      source_name: tool.name,
      callable: true,
      input_schema_ref: tool.inputSchema === undefined ? null : `${sourceRef}#tool.${unit}.inputSchema`,
      output_schema_ref: tool.outputSchema === undefined ? null : `${sourceRef}#tool.${unit}.outputSchema`,
      facts: [{
        kind: 'metadata',
        source: factRef,
        locator: `tools/list item named ${tool.name}`,
        supports,
        content: stableJson(tool).trim(),
      }],
    }, `MCP tool ${tool.name}`)
  })
}

export async function loadMcpToolsListSource(path: string): Promise<McpToolsListSource> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    throw new Error(`${path} is not valid MCP tools/list source JSON`, { cause: error })
  }
  return parseMcpToolsListSource(raw, path)
}

/** Write deterministic per-Tool inventories under a real output directory inside cwd. */
export async function writeMcpToolInventories(sourcePath: string, provider: string, outputDirectory: string, cwd = process.cwd()): Promise<string[]> {
  const root = await realpath(cwd)
  const sourceFile = resolve(sourcePath)
  const sourceRelative = relative(root, sourceFile)
  if (sourceRelative === '' || sourceRelative === '..' || sourceRelative.startsWith(`..${sep}`)) throw new Error('MCP source file must be inside cwd')
  const sourceInfo = await lstat(sourceFile)
  if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()) throw new Error('MCP source must be a regular non-symlink file')
  const output = resolve(outputDirectory)
  const outputRelative = relative(root, output)
  if (outputRelative === '' || outputRelative === '..' || outputRelative.startsWith(`..${sep}`)) throw new Error('MCP inventory output must be a child directory of cwd')
  await mkdir(output, { recursive: true })
  const outputReal = await realpath(output)
  if (outputReal !== root && !outputReal.startsWith(`${root}${sep}`)) throw new Error('MCP inventory output escapes cwd')
  const outputInfo = await lstat(output)
  if (!outputInfo.isDirectory() || outputInfo.isSymbolicLink()) throw new Error('MCP inventory output must be a real directory')
  const inventories = adaptMcpToolsListSource(await loadMcpToolsListSource(sourceFile), provider, sourceRelative.split(sep).join('/'))
  const expected = new Set(inventories.map(inventory => `${inventory.suggestedId.slice(inventory.provider.length + 1)}.json`))
  for (const child of await readdir(output, { withFileTypes: true })) {
    if (child.isSymbolicLink() || !child.isFile() || !expected.has(child.name)) throw new Error(`MCP inventory output contains unexpected entry: ${child.name}`)
  }
  const written: string[] = []
  for (const inventory of inventories) {
    const name = `${inventory.suggestedId.slice(inventory.provider.length + 1)}.json`
    const path = resolve(output, name)
    await writeFile(path, stableJson(ecosystemUnitInventoryJson(inventory)), 'utf8')
    written.push(path)
  }
  return written
}
