import { lstat, realpath } from 'node:fs/promises'
import { dirname, extname, isAbsolute, posix, relative, resolve, sep } from 'node:path'
import { ecosystemUnitInventoryJson, mcpTaskBranchValues, parseEcosystemUnitInventory, type EcosystemFactKind, type EcosystemUnitInventory } from './ecosystem-extract.js'
import { run } from '../../../core/shared/process.js'

const TEXT_EXTENSIONS = new Set(['.md', '.mdx', '.rst', '.txt', '.py', '.rs', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.yaml', '.yml'])
const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.rst', '.txt'])
const CODE_EXTENSIONS = new Set(['.py', '.rs', '.ts', '.tsx', '.js', '.mjs', '.cjs'])
const MAX_MATCHED_FILES = 96
const MAX_FACTS = 3
const MAX_SNIPPET_BYTES = 16_384
const MAX_BRANCH_FACTS = 24
const MAX_BRANCH_SNIPPET_BYTES = 8_192
const MAX_INDEXED_CONTEXT_FILES = 4_096
const MAX_INDEXED_CONTEXT_FILE_BYTES = 524_288
const MAX_REQUESTED_SNIPPET_BYTES = 8_192
const ROOT_LICENSE_FILES = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'COPYING', 'COPYING.md', 'COPYING.txt']

interface PinnedCheckout {
  root: string
  repository: string
  revision: string
}

interface FocusedSnippet {
  path: string
  line: number
  kind: Extract<EcosystemFactKind, 'documentation' | 'source-code'>
  content: string
  supports: string[]
  branch?: string
}

export interface EcosystemContextFile {
  path: string
  kind: Extract<EcosystemFactKind, 'documentation' | 'source-code'>
  bytes: number
}

export interface EcosystemContextFileRequest {
  path: string
  searchTerms: string[]
}

export interface EcosystemPinnedContextReader {
  files: EcosystemContextFile[]
  readRequests: (requests: EcosystemContextFileRequest[], branch: string, round: number) => Promise<EcosystemUnitInventory['facts']>
}

function posixPath(value: string): string {
  return value.split(sep).join('/')
}

function safeGitPath(value: string): string | undefined {
  const normalized = value.replaceAll('\\', '/')
  if (normalized === '' || normalized.startsWith('/') || /[\0\r\n]/.test(normalized) || normalized.split('/').includes('..') || isAbsolute(value)) return undefined
  return normalized
}

async function git(checkout: string, args: string[], label: string, maxOutputBytes = 1024 * 1024): Promise<string> {
  const result = await run(['git', '-C', checkout, ...args], { cwd: checkout, timeoutMs: 30_000, maxOutputBytes })
  if (result.exitCode !== 0) throw new Error(`could not ${label}: ${result.stderr.trim() || result.stdout.trim()}`)
  return result.stdout
}

async function pinnedCheckout(path: string, inventory: EcosystemUnitInventory): Promise<PinnedCheckout> {
  const input = resolve(path)
  const info = await lstat(input)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('context source must be a real non-symlink Git checkout')
  const root = await realpath(input)
  const remote = (await git(root, ['config', '--get', 'remote.origin.url'], 'read context source origin')).trim().replace(/\.git$/, '')
  if (remote !== inventory.source.repository.replace(/\.git$/, '')) throw new Error('context source origin does not match Inventory repository')
  const revision = (await git(root, ['rev-parse', '--verify', 'HEAD^{commit}'], 'read context source revision')).trim()
  if (revision !== inventory.source.revision) throw new Error('context source revision does not match Inventory revision')
  if ((await git(root, ['status', '--porcelain=v1', '--untracked-files=all'], 'inspect context source status')).trim() !== '') throw new Error('context source must be clean')
  return { root, repository: inventory.source.repository, revision }
}

async function matchingPaths(checkout: PinnedCheckout, terms: string[]): Promise<string[]> {
  const paths = new Set<string>()
  for (const term of [...new Set(terms.map(value => value.trim()).filter(Boolean))]) {
    const result = await run(['git', '-C', checkout.root, 'grep', '-l', '-I', '-F', '-e', term, checkout.revision, '--'], { cwd: checkout.root, timeoutMs: 30_000, maxOutputBytes: 1024 * 1024 })
    if (result.exitCode !== 0 && result.exitCode !== 1) throw new Error(`could not search pinned context: ${result.stderr.trim()}`)
    for (const line of result.stdout.split(/\r?\n/)) {
      const raw = line.startsWith(`${checkout.revision}:`) ? line.slice(checkout.revision.length + 1) : line
      const path = safeGitPath(raw.trim())
      if (path !== undefined && TEXT_EXTENSIONS.has(extname(path).toLowerCase())) paths.add(path)
    }
  }
  return [...paths].sort().slice(0, MAX_MATCHED_FILES)
}

async function readPinnedFile(checkout: PinnedCheckout, path: string): Promise<string | undefined> {
  const safe = safeGitPath(path)
  if (safe === undefined) return undefined
  const result = await run(['git', '-C', checkout.root, 'show', `${checkout.revision}:${safe}`], { cwd: checkout.root, timeoutMs: 30_000, maxOutputBytes: 512 * 1024 })
  return result.exitCode === 0 && result.stdout.trim() !== '' ? result.stdout : undefined
}

async function indexedContextFiles(checkout: PinnedCheckout): Promise<EcosystemContextFile[]> {
  const output = await git(checkout.root, ['ls-tree', '-r', '--long', checkout.revision], 'index pinned context files', 4 * 1024 * 1024)
  const files: EcosystemContextFile[] = []
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^(\d{6})\s+blob\s+[0-9a-f]+\s+(\d+)\t(.+)$/)
    if (match === null || match[1] === '120000') continue
    const path = safeGitPath(match[3]!)
    const bytes = Number(match[2])
    if (path === undefined || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_INDEXED_CONTEXT_FILE_BYTES) continue
    const extension = extname(path).toLowerCase()
    if (!TEXT_EXTENSIONS.has(extension)) continue
    const kind: EcosystemContextFile['kind'] = DOC_EXTENSIONS.has(extension) ? 'documentation' : 'source-code'
    files.push({ path, kind, bytes })
    if (files.length > MAX_INDEXED_CONTEXT_FILES) throw new Error(`pinned context has more than ${MAX_INDEXED_CONTEXT_FILES} eligible text files`)
  }
  return files.sort((left, right) => left.path.localeCompare(right.path))
}

function requestedSnippet(content: string, searchTerms: string[]): { line: number; content: string } | undefined {
  const lines = content.split(/\r?\n/)
  const normalized = searchTerms.map(term => term.trim().toLowerCase()).filter(Boolean)
  let match: number | undefined
  for (const term of normalized) {
    const matches: number[] = []
    for (let index = 0; index < lines.length; index += 1) if (lines[index]!.toLowerCase().includes(term)) matches.push(index)
    if (matches.length === 0) continue
    const executableMatches = matches.filter(index => !/^\s*(?:use\s|import\s|from\s|#include\b)/i.test(lines[index]!))
    const normalizedTerm = term.replace(/[^a-z0-9_]+/g, '')
    match = executableMatches.find(index => {
      const declared = lines[index]!.toLowerCase().match(/\b(?:fn|def|function)\s+([a-z0-9_]+)/)?.[1]
      return declared !== undefined && declared === normalizedTerm
    })
      ?? executableMatches.find(index => /\b(?:async\s+)?(?:fn|def|function|class)\b/i.test(lines[index]!))
      ?? executableMatches.find(index => /(?:\bnew\s+|::new\s*\(|\w+\s*\()/i.test(lines[index]!))
      ?? executableMatches[0]
      ?? matches[0]
    break
  }
  if (match === undefined) return undefined
  const declaration = lines[match]!
  if (/\b(?:async\s+)?(?:fn|function)\b/i.test(declaration)) {
    let opened = false
    let depth = 0
    for (let index = match; index < lines.length; index += 1) {
      const structural = lines[index]!.replace(/"(?:\\.|[^"\\])*"/g, '""').replace(/\/\/.*$/, '')
      for (const character of structural) {
        if (character === '{') { opened = true; depth += 1 }
        else if (character === '}' && opened) depth -= 1
      }
      if (opened && depth === 0) return boundedSnippet(lines, match, index + 1, MAX_REQUESTED_SNIPPET_BYTES)
    }
  }
  if (/^\s*(?:async\s+)?def\s+/i.test(declaration)) {
    const indentation = declaration.match(/^\s*/)![0].length
    let end = match + 1
    while (end < lines.length) {
      const line = lines[end]!
      if (line.trim() !== '' && line.match(/^\s*/)![0].length <= indentation) break
      end += 1
    }
    return boundedSnippet(lines, match, end, MAX_REQUESTED_SNIPPET_BYTES)
  }
  return boundedSnippet(lines, match - 12, match + 120, MAX_REQUESTED_SNIPPET_BYTES)
}

/** Open a read-only view of eligible text files from the Inventory's exact Git revision. */
export async function openEcosystemPinnedContextReader(inventory: EcosystemUnitInventory, checkoutPath: string): Promise<EcosystemPinnedContextReader> {
  const checkout = await pinnedCheckout(checkoutPath, inventory)
  const files = await indexedContextFiles(checkout)
  const indexed = new Map(files.map(file => [file.path, file]))
  const prefix = sourcePrefix(checkout.repository)
  return {
    files,
    readRequests: async (requests, branch, round) => {
      if (!Number.isSafeInteger(round) || round < 1 || round > 2) throw new Error('context request round must be 1 or 2')
      if (requests.length !== 1) throw new Error('each context request round must select exactly one file')
      const request = requests[0]!
      const file = indexed.get(request.path)
      if (file === undefined) throw new Error(`requested context file is not in the pinned index: ${request.path}`)
      if (request.searchTerms.length < 1 || request.searchTerms.length > 6) throw new Error('context request must contain one to six search terms')
      const content = await readPinnedFile(checkout, file.path)
      if (content === undefined) throw new Error(`requested pinned context file could not be read: ${file.path}`)
      const selected = requestedSnippet(content, request.searchTerms)
      if (selected === undefined || selected.content === '') throw new Error(`requested search terms were not found in pinned context file: ${file.path}`)
      const source = `github:${prefix}@${checkout.revision}/${file.path}#branch-${encodeURIComponent(branch)}-${selected.line}-${round + 100}`
      return [{ kind: file.kind, source, locator: `${file.path}:${selected.line}`, supports: file.kind === 'documentation' ? DOC_SUPPORTS : CODE_SUPPORTS, content: selected.content }]
    },
  }
}

function normalizedLicenseExpression(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > 128 || /[\0\r\n]/.test(trimmed) || /^(?:unknown|unlicensed|see\s+license|proprietary)/i.test(trimmed)) return undefined
  if (!/^[A-Za-z0-9().+\-\s]+$/.test(trimmed)) return undefined
  return trimmed
}

function manifestLicense(path: string, content: string): string | undefined {
  if (path === 'package.json') {
    try {
      const parsed = JSON.parse(content) as { license?: unknown }
      return typeof parsed.license === 'string' ? normalizedLicenseExpression(parsed.license) : undefined
    } catch { return undefined }
  }
  const textValue = content.match(/^license\s*=\s*\{\s*text\s*=\s*["']([^"']+)["']\s*\}/m)?.[1]
    ?? content.match(/^license\s*=\s*["']([^"']+)["']/m)?.[1]
  return textValue === undefined ? undefined : normalizedLicenseExpression(textValue)
}

function licenseFromText(content: string): string | undefined {
  if (/MIT License/i.test(content) && /Permission is hereby granted, free of charge/i.test(content)) return 'MIT'
  if (/Apache License\s+Version 2\.0/i.test(content)) return 'Apache-2.0'
  if (/Mozilla Public License\s+Version 2\.0/i.test(content)) return 'MPL-2.0'
  if (/GNU AFFERO GENERAL PUBLIC LICENSE[\s\S]{0,160}Version 3/i.test(content)) return 'AGPL-3.0-only'
  if (/GNU GENERAL PUBLIC LICENSE[\s\S]{0,160}Version 3/i.test(content)) return 'GPL-3.0-only'
  if (/GNU GENERAL PUBLIC LICENSE[\s\S]{0,160}Version 2/i.test(content)) return 'GPL-2.0-only'
  if (/Redistribution and use in source and binary forms[\s\S]+Neither the name/i.test(content)) return 'BSD-3-Clause'
  if (/Redistribution and use in source and binary forms/i.test(content)) return 'BSD-2-Clause'
  return undefined
}

async function pinnedCheckoutLicense(checkout: PinnedCheckout): Promise<string | undefined> {
  for (const path of ['package.json', 'pyproject.toml', 'Cargo.toml']) {
    const content = await readPinnedFile(checkout, path)
    if (content === undefined) continue
    const license = manifestLicense(path, content)
    if (license !== undefined) return license
  }
  for (const path of ROOT_LICENSE_FILES) {
    const content = await readPinnedFile(checkout, path)
    if (content === undefined) continue
    const license = licenseFromText(content)
    if (license !== undefined) return license
  }
  return undefined
}

function boundedSnippet(lines: string[], start: number, end: number, maxBytes = MAX_SNIPPET_BYTES): { line: number; content: string } {
  const first = Math.max(0, start)
  const selected: string[] = []
  let bytes = 0
  for (const line of lines.slice(first, Math.min(lines.length, end))) {
    const next = Buffer.byteLength(line) + 1
    if (bytes + next > maxBytes) break
    selected.push(line)
    bytes += next
  }
  return { line: first + 1, content: selected.join('\n').trim() }
}

function documentationSnippet(content: string, term: string, exactHeadingOnly = false): { line: number; content: string } | undefined {
  const lines = content.split(/\r?\n/)
  const needle = term.toLowerCase()
  const heading = lines.findIndex(line => {
    const match = line.match(/^#{1,6}\s+(.+?)\s*$/)
    if (match === null) return false
    const title = match[1]!.replace(/[`*]/g, '').trim().toLowerCase()
    return exactHeadingOnly ? title === needle : title.includes(needle)
  })
  if (heading >= 0) {
    const level = lines[heading]!.match(/^#+/)![0].length
    let end = heading + 1
    while (end < lines.length && !(new RegExp(`^#{1,${level}}\\s+`).test(lines[end]!))) end += 1
    return boundedSnippet(lines, heading, Math.min(end, heading + 120))
  }
  if (exactHeadingOnly) return undefined
  const match = lines.findIndex(line => line.toLowerCase().includes(needle))
  return match < 0 ? undefined : boundedSnippet(lines, match - 12, match + 36)
}

function codeSnippet(content: string, terms: string[], requiredPattern: RegExp): { line: number; content: string } | undefined {
  const lines = content.split(/\r?\n/)
  const needles = terms.map(term => term.toLowerCase())
  for (let index = 0; index < lines.length; index += 1) {
    if (!needles.some(term => lines[index]!.toLowerCase().includes(term))) continue
    const window = lines.slice(Math.max(0, index - 24), Math.min(lines.length, index + 48)).join('\n')
    if (requiredPattern.test(window)) return boundedSnippet(lines, index - 24, index + 48)
  }
  return undefined
}

const DOC_SUPPORTS = ['description', 'aliases', 'tags', 'domain', 'subdomain', 'task', 'inputs', 'outputs', 'database']
const CODE_SUPPORTS = ['description', 'callable', 'domain', 'subdomain', 'task', 'inputs', 'outputs', 'database']

async function snippetsFromMatches(checkout: PinnedCheckout, paths: string[], terms: string[], mode: 'mcp' | 'cli' | 'dsh-plugin'): Promise<FocusedSnippet[]> {
  const snippets: FocusedSnippet[] = []
  const rankedPaths = [...paths].sort((left, right) => {
    const rank = (path: string): number => {
      const extension = extname(path).toLowerCase()
      if (mode === 'dsh-plugin' || mode === 'mcp') return CODE_EXTENSIONS.has(extension) ? 0 : 1
      if (!DOC_EXTENSIONS.has(extension)) return 4
      const lower = path.toLowerCase()
      if (/(?:^|\/)readme\.(?:md|mdx|rst|txt)$/.test(lower)) return 0
      if (lower.startsWith('docs/')) return 1
      if (lower.includes('/experiments/')) return 3
      return 2
    }
    return rank(left) - rank(right) || left.localeCompare(right)
  })
  for (const path of rankedPaths) {
    if (snippets.length >= MAX_FACTS) break
    const content = await readPinnedFile(checkout, path)
    if (content === undefined) continue
    const extension = extname(path).toLowerCase()
    let selected: { line: number; content: string } | undefined
    let kind: FocusedSnippet['kind']
    if (DOC_EXTENSIONS.has(extension) && mode !== 'dsh-plugin') {
      selected = terms.map(term => documentationSnippet(content, term, mode === 'mcp')).find(value => value !== undefined)
      kind = 'documentation'
    } else if (CODE_EXTENSIONS.has(extension) && mode !== 'cli') {
      const pattern = mode === 'dsh-plugin' ? /ctx\.tools|defineTool|tools\.register/i
        : mode === 'mcp' ? /register|\.tool\s*\(|@\w*tool|#\[\w*tool|defineTool|tools\/list/i
          : /class\s+|def\s+|Tool\b/
      selected = codeSnippet(content, terms, pattern)
      kind = 'source-code'
    } else continue
    if (selected !== undefined && selected.content !== '') snippets.push({ path, line: selected.line, kind, content: selected.content, supports: kind === 'documentation' ? DOC_SUPPORTS : CODE_SUPPORTS })
  }
  return snippets
}

function normalizedCodeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '')
}

async function pinnedCodePaths(checkout: PinnedCheckout): Promise<string[]> {
  const output = await git(checkout.root, ['ls-tree', '-r', '--name-only', checkout.revision], 'list pinned context files')
  return output.split(/\r?\n/).map(value => value.trim()).filter(path => {
    const lower = path.toLowerCase()
    return safeGitPath(path) !== undefined
      && lower.startsWith('src/')
      && CODE_EXTENSIONS.has(extname(path).toLowerCase())
      && !/(?:^|\/)(?:tests?|fixtures?|examples?)(?:[./]|$)/.test(lower)
  })
}

function branchPathScore(path: string, branch: string, operationTerms: string[]): number | undefined {
  const rawComponents = path.toLowerCase().split('/')
  const components = rawComponents.map((component, index) => normalizedCodeToken(index === rawComponents.length - 1
    ? component.slice(0, Math.max(0, component.length - extname(component).length))
    : component))
  const branchToken = normalizedCodeToken(branch)
  if (branchToken === '' || !components.includes(branchToken)) return undefined
  const operationIndex = components.findIndex(component => operationTerms.includes(component))
  const branchIndex = components.indexOf(branchToken)
  const isEntityPath = components.includes('entities')
  const terminal = components.at(-1) ?? ''
  const rootImplementationBonus = terminal === branchToken || terminal === 'mod' || operationTerms.includes(terminal) ? -3 : 0
  return (isEntityPath ? 0 : 20)
    + (operationIndex >= 0 ? 0 : 5)
    + Math.abs((operationIndex < 0 ? components.length - 1 : operationIndex) - branchIndex)
    + components.length
    + rootImplementationBonus
}

function branchCodeSnippet(content: string, operationTerms: string[]): { line: number; content: string } | undefined {
  const lines = content.split(/\r?\n/)
  const candidates: Array<{ index: number; score: number }> = []
  for (let index = 0; index < lines.length; index += 1) {
    const compact = normalizedCodeToken(lines[index]!)
    for (const term of operationTerms) {
      if (term === '' || !compact.includes(term)) continue
      const lower = lines[index]!.toLowerCase()
      const declaration = /(?:async\s+)?(?:fn|def|function)\s+|\bclass\s+|\bconst\s+/.test(lower)
      if (!declaration) continue
      const declaredName = lower.match(/\b(?:fn|def|function)\s+([a-z0-9_]+)/)?.[1]
      const normalizedName = declaredName === undefined ? '' : normalizedCodeToken(declaredName)
      const exactOperation = normalizedName === term || normalizedName === `${term}page`
      const startsWithOperation = normalizedName.startsWith(term)
      const pageOperation = normalizedName === `${term}page` || normalizedName.endsWith('page')
      candidates.push({ index, score: (exactOperation ? 0 : startsWithOperation ? 1 : 4) + (pageOperation ? -1 : 0) + index / Math.max(lines.length, 1) })
    }
  }
  candidates.sort((left, right) => left.score - right.score || left.index - right.index)
  const start = candidates[0]?.index
  if (start === undefined) return undefined
  return boundedSnippet(lines, start - 14, start + 90, MAX_BRANCH_SNIPPET_BYTES)
}

function includeSearchModuleHeader(path: string, content: string, selected: { line: number; content: string }): { line: number; content: string } {
  const lower = path.toLowerCase()
  if (!/(?:^|\/)search(?:\/|\.(?:py|rs|ts|tsx|js|mjs|cjs)$)/.test(lower) || selected.line <= 28) return selected
  const header = boundedSnippet(content.split(/\r?\n/), 0, 28, 2_048).content
  const separator = '\n\n... omitted lines outside this focused search implementation ...\n\n'
  const remaining = MAX_BRANCH_SNIPPET_BYTES - Buffer.byteLength(header) - Buffer.byteLength(separator)
  if (remaining <= 0) return selected
  const body = boundedSnippet(selected.content.split(/\r?\n/), 0, Number.MAX_SAFE_INTEGER, remaining).content
  return { line: 1, content: `${header}${separator}${body}` }
}

async function mcpBranchImplementationSnippets(inventory: EcosystemUnitInventory, checkout: PinnedCheckout): Promise<FocusedSnippet[]> {
  const branches = mcpTaskBranchValues(inventory).slice(0, MAX_BRANCH_FACTS)
  if (branches.length < 2) return []
  const operationTerms = [...new Set(inventory.sourceName.split(/[^A-Za-z0-9]+|(?=[A-Z][a-z])/).map(normalizedCodeToken).filter(value => value.length >= 3))]
  if (operationTerms.length === 0) return []
  const paths = await pinnedCodePaths(checkout)
  const snippets: FocusedSnippet[] = []
  for (const branch of branches) {
    const ranked = paths.map(path => ({ path, score: branchPathScore(path, branch, operationTerms) }))
      .filter((item): item is { path: string; score: number } => item.score !== undefined)
      .sort((left, right) => left.score - right.score || left.path.localeCompare(right.path))
    for (const item of ranked.slice(0, 8)) {
      const content = await readPinnedFile(checkout, item.path)
      if (content === undefined) continue
      const focused = branchCodeSnippet(content, operationTerms)
      if (focused === undefined || focused.content === '') continue
      const selected = includeSearchModuleHeader(item.path, content, focused)
      snippets.push({ path: item.path, line: selected.line, kind: 'source-code', content: selected.content, supports: CODE_SUPPORTS, branch })
      break
    }
  }
  return snippets
}

async function mcpSnippets(inventory: EcosystemUnitInventory, checkout: PinnedCheckout): Promise<FocusedSnippet[]> {
  const terms = [inventory.sourceName]
  const name = inventory.sourceName
  const probes = [`\`${name} `, `\`${name}\``, `"${name}"`, `'${name}'`, `${name}(`]
  const branchImplementations = await mcpBranchImplementationSnippets(inventory, checkout)
  if (branchImplementations.length > 0) return branchImplementations
  return await snippetsFromMatches(checkout, await matchingPaths(checkout, probes), terms, 'mcp')
}

async function cliSnippets(inventory: EcosystemUnitInventory, checkout: PinnedCheckout): Promise<FocusedSnippet[]> {
  const terms = [inventory.sourceName]
  const name = inventory.sourceName
  const probes = [`\`${name} `, `\`${name}\``, `"${name}"`, `'${name}'`, `${name}(`]
  return await snippetsFromMatches(checkout, await matchingPaths(checkout, probes), terms, 'cli')
}

async function dshPluginSnippets(inventory: EcosystemUnitInventory, checkout: PinnedCheckout): Promise<FocusedSnippet[]> {
  const terms = [inventory.sourceName]
  const name = inventory.sourceName
  const probes = [`"${name}"`, `'${name}'`, `\`${name}\``]
  return await snippetsFromMatches(checkout, await matchingPaths(checkout, probes), terms, 'dsh-plugin')
}

function directSkillReferences(inventory: EcosystemUnitInventory): string[] {
  const references = new Set<string>()
  for (const fact of inventory.facts) {
    if (fact.kind !== 'documentation' && !fact.source.endsWith('#SKILL.md')) continue
    const base = posix.dirname((fact.locator ?? 'SKILL.md').replaceAll('\\', '/'))
    const pattern = /(?:\]\(|\b)((?:references|scripts)\/[A-Za-z0-9._/-]+)/g
    for (const match of fact.content.matchAll(pattern)) {
      const path = safeGitPath(posix.normalize(posix.join(base, match[1]!)))
      if (path !== undefined) references.add(path)
    }
  }
  return [...references].sort().slice(0, MAX_FACTS)
}

async function skillSnippets(inventory: EcosystemUnitInventory, checkout: PinnedCheckout): Promise<FocusedSnippet[]> {
  const snippets: FocusedSnippet[] = []
  for (const path of directSkillReferences(inventory)) {
    const content = await readPinnedFile(checkout, path)
    if (content === undefined) continue
    const kind: FocusedSnippet['kind'] = DOC_EXTENSIONS.has(extname(path).toLowerCase()) ? 'documentation' : 'source-code'
    const bounded = boundedSnippet(content.split(/\r?\n/), 0, 160)
    if (bounded.content !== '') snippets.push({ path, line: 1, kind, content: bounded.content, supports: kind === 'documentation' ? DOC_SUPPORTS : CODE_SUPPORTS })
  }
  return snippets
}

function sourcePrefix(repository: string): string {
  const url = new URL(repository)
  return `${url.hostname}${url.pathname.replace(/\.git$/, '').replace(/^\//, '') === '' ? '' : `/${url.pathname.replace(/\.git$/, '').replace(/^\//, '')}`}`
}

/** Dispatch by component type and append only bounded, pinned facts. */
export async function enrichEcosystemInventoryFromCheckout(inventory: EcosystemUnitInventory, checkoutPath: string): Promise<EcosystemUnitInventory> {
  const checkout = await pinnedCheckout(checkoutPath, inventory)
  const license = await pinnedCheckoutLicense(checkout)
  const snippets = inventory.type === 'mcp' ? await mcpSnippets(inventory, checkout)
      : inventory.type === 'skill' ? await skillSnippets(inventory, checkout)
        : inventory.type === 'cli' ? await cliSnippets(inventory, checkout)
          : await dshPluginSnippets(inventory, checkout)
  const existing = new Set(inventory.facts.map(fact => fact.source))
  const prefix = sourcePrefix(checkout.repository)
  const facts = [...inventory.facts]
  for (const [index, snippet] of snippets.entries()) {
    const scope = snippet.branch === undefined ? 'context' : `branch-${encodeURIComponent(snippet.branch)}`
    const source = `github:${prefix}@${checkout.revision}/${snippet.path}#${scope}-${snippet.line}-${index + 1}`
    if (existing.has(source)) continue
    existing.add(source)
    facts.push({ kind: snippet.kind, source, locator: `${snippet.path}:${snippet.line}`, supports: snippet.supports, content: snippet.content })
  }
  return parseEcosystemUnitInventory({ ...(ecosystemUnitInventoryJson(inventory) as Record<string, unknown>), license: license ?? inventory.license ?? null, facts }, 'enriched ecosystem inventory')
}
