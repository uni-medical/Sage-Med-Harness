import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, relative, resolve, sep } from 'node:path'
import { parse } from 'yaml'
import { ecosystemUnitInventoryJson, parseEcosystemUnitInventory, type EcosystemUnitInventory } from './ecosystem-extract.js'
import { stableJson } from '../../../core/shared/stable-json.js'

const REVISION = /^[0-9a-f]{40}$/
const SHA256 = /^[a-f0-9]{64}$/
const UNIT = /^[a-z0-9][a-z0-9._-]{0,127}$/
const SOURCE_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:/#@~-]{0,511}$/
const MAX_SKILL_BYTES = 512 * 1024
export const SKILL_SOURCE_BOUNDARY = 'Static source review only; dependencies were not installed and referenced code was not executed.'

export interface SkillSourceSnapshot {
  schemaVersion: 1
  boundary: typeof SKILL_SOURCE_BOUNDARY
  source: { repository: string; revision: string; path: string }
  files: Array<{ path: string; sha256: string }>
  skill: { path: string; sha256: string; content: string }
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

function safePath(value: unknown, label: string): string {
  const result = text(value, label)
  if (result.startsWith('/') || result.includes('\\') || result.split('/').some(part => part === '' || part === '.' || part === '..')) throw new Error(`${label} must be a safe repository-relative path`)
  return result
}

function safeSourceReference(value: string): string {
  if (!SOURCE_REFERENCE.test(value) || value.includes('..') || value.includes('\\')) throw new Error('Skill source reference must be a safe repository-relative path')
  return value
}

function digest(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

/** Parse a pinned, content-addressed Skill source snapshot. */
export function parseSkillSourceSnapshot(raw: unknown, label = 'Skill source snapshot'): SkillSourceSnapshot {
  const root = object(raw, label)
  exactKeys(root, ['schema_version', 'boundary', 'source', 'files', 'skill'], label)
  if (root.schema_version !== 1) throw new Error(`${label}.schema_version must be 1`)
  if (root.boundary !== SKILL_SOURCE_BOUNDARY) throw new Error(`${label}.boundary must preserve the static-review-only boundary`)
  const source = object(root.source, `${label}.source`)
  exactKeys(source, ['repository', 'revision', 'path'], `${label}.source`)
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
  const sourcePath = safePath(source.path, `${label}.source.path`)
  if (!Array.isArray(root.files) || root.files.length === 0 || root.files.length > 300) throw new Error(`${label}.files must contain 1 to 300 records`)
  const seen = new Set<string>()
  const files = root.files.map((value, index) => {
    const file = object(value, `${label}.files[${index}]`)
    exactKeys(file, ['path', 'sha256'], `${label}.files[${index}]`)
    const path = safePath(file.path, `${label}.files[${index}].path`)
    if (seen.has(path)) throw new Error(`${label}.files contains duplicate path: ${path}`)
    seen.add(path)
    const sha256 = text(file.sha256, `${label}.files[${index}].sha256`)
    if (!SHA256.test(sha256)) throw new Error(`${label}.files[${index}].sha256 must be a SHA-256 digest`)
    return { path, sha256 }
  }).sort((left, right) => left.path.localeCompare(right.path))
  const skill = object(root.skill, `${label}.skill`)
  exactKeys(skill, ['path', 'sha256', 'content'], `${label}.skill`)
  const skillPath = safePath(skill.path, `${label}.skill.path`)
  if (skillPath !== `${sourcePath}/SKILL.md`) throw new Error(`${label}.skill.path must identify SKILL.md under source.path`)
  if (typeof skill.content !== 'string' || skill.content.trim() === '') throw new Error(`${label}.skill.content must be a non-empty string`)
  const content = skill.content
  if (Buffer.byteLength(content) > MAX_SKILL_BYTES) throw new Error(`${label}.skill.content exceeds 512 KiB`)
  const skillSha256 = text(skill.sha256, `${label}.skill.sha256`)
  if (!SHA256.test(skillSha256) || skillSha256 !== digest(content)) throw new Error(`${label}.skill.sha256 does not match content`)
  const listed = files.find(file => file.path === skillPath)
  if (listed?.sha256 !== skillSha256) throw new Error(`${label}.files must contain the matching SKILL.md digest`)
  return {
    schemaVersion: 1,
    boundary: SKILL_SOURCE_BOUNDARY,
    source: { repository: repositoryUrl.toString(), revision, path: sourcePath },
    files,
    skill: { path: skillPath, sha256: skillSha256, content },
  }
}

function frontmatter(content: string): { name: string; description: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)
  if (match === null) throw new Error('SKILL.md must begin with YAML frontmatter')
  let raw: unknown
  try {
    raw = parse(match[1]!) as unknown
  } catch (error) {
    throw new Error('SKILL.md frontmatter is not valid YAML', { cause: error })
  }
  const source = object(raw, 'SKILL.md frontmatter')
  return { name: text(source.name, 'SKILL.md frontmatter.name'), description: text(source.description, 'SKILL.md frontmatter.description') }
}

function unitId(name: string): string {
  const normalized = name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
  if (!UNIT.test(normalized)) throw new Error(`Skill name cannot form a safe Entry unit id: ${name}`)
  return normalized
}

/** Convert one fixed Skill snapshot into its single minimal-unit Inventory. */
export function adaptSkillSourceSnapshot(source: SkillSourceSnapshot, provider: string, sourceRefValue: string): EcosystemUnitInventory {
  const sourceRef = safeSourceReference(sourceRefValue)
  const metadata = frontmatter(source.skill.content)
  const unit = unitId(metadata.name)
  return parseEcosystemUnitInventory({
    schema_version: 1,
    source: { repository: source.source.repository, revision: source.source.revision },
    type: 'skill',
    provider,
    suggested_id: `${provider}/${unit}`,
    source_name: metadata.name,
    callable: true,
    input_schema_ref: null,
    output_schema_ref: null,
    facts: [{
      kind: 'documentation',
      source: `${sourceRef}#SKILL.md`,
      locator: source.skill.path,
      supports: ['name', 'description', 'aliases', 'tags', 'callable', 'domain', 'subdomain', 'task', 'inputs', 'outputs', 'database'],
      content: source.skill.content,
    }],
  }, `Skill ${metadata.name}`)
}

export async function loadSkillSourceSnapshot(path: string): Promise<SkillSourceSnapshot> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    throw new Error(`${path} is not valid Skill source snapshot JSON`, { cause: error })
  }
  return parseSkillSourceSnapshot(raw, path)
}

export async function writeSkillInventory(sourcePath: string, provider: string, outputPath: string, cwd = process.cwd()): Promise<string> {
  const root = await realpath(cwd)
  const sourceFile = resolve(sourcePath)
  const sourceRelative = relative(root, sourceFile)
  if (sourceRelative === '' || sourceRelative === '..' || sourceRelative.startsWith(`..${sep}`)) throw new Error('Skill source snapshot must be inside cwd')
  const sourceInfo = await lstat(sourceFile)
  if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()) throw new Error('Skill source snapshot must be a regular non-symlink file')
  const output = resolve(outputPath)
  const outputRelative = relative(root, output)
  if (outputRelative === '' || outputRelative === '..' || outputRelative.startsWith(`..${sep}`)) throw new Error('Skill inventory output must be inside cwd')
  await mkdir(dirname(output), { recursive: true })
  const parentReal = await realpath(dirname(output))
  if (parentReal !== root && !parentReal.startsWith(`${root}${sep}`)) throw new Error('Skill inventory output escapes cwd')
  const existing = await lstat(output).catch(() => undefined)
  if (existing?.isSymbolicLink() === true || (existing !== undefined && !existing.isFile())) throw new Error('Skill inventory output must be a regular non-symlink file')
  const inventory = adaptSkillSourceSnapshot(await loadSkillSourceSnapshot(sourceFile), provider, sourceRelative.split(sep).join('/'))
  await writeFile(output, stableJson(ecosystemUnitInventoryJson(inventory)), 'utf8')
  return output
}
