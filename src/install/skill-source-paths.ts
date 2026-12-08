// LOCKED: false
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { isOptionalSkillDataset, SKILL_IGNORED_DIRECTORIES, SKILL_MAX_FILES } from './skill-limits.js'

export interface SkillSourceEntry { path: string; mode: string; sha?: string }
export interface SkillMaterializedFile extends SkillSourceEntry { outputPath: string }
export interface SkillMaterializationEvidence {
  requestedSubpath: string
  resolvedSubpath: string
  links: { path: string; target: string; blob: string; outputPath: string }[]
  omittedTutorials?: { path: string; revision: string }[]
}

const DATA_ANALYSIS_DIRECTORY = 'Skills/Research_Tools/Data_Analysis'
const DATA_ANALYSIS_TUTORIALS = {
  'python/numpy-tutorials': '7b044f984662c56ea989a64b3aedc4cc55edc137',
  'python/pandas-cookbook': '69d3389e4d9fee6dcf8e59e4c91397e81da79163',
  'python/pandas-workshop': 'cbe8e758d22a6bbf0278fd5c99e96ad5dfdfe35d',
  'r/r-tidyverse-series': 'd5d070a5a9d624da94481c502fd914af709a23b2',
  'r/tidyverse-workshop': '1978a1260387ee65d1917865c3c4e3f6f990bb5e',
  'sql/biomedsql': 'e67ebf287e34e1ec7bd058bb37c125dffd8cd3a2',
  'sql/healthcare-sql': 'bdba35c8a665466a907b4d8a45811198095dfdfb',
  'sql/sql-for-analytics': '5246a920bc4917e4170a442b5bf55cbaf25246b4',
  'visualization/data-viz-projects': 'df39adb0d36d961759ef14e654a6a1efca917585',
  'visualization/tableau-powerbi-learning': '0289226b18b8c340601eb882be00355b62d7df34',
}

/** The Skill references tutorials/README.md, which lists the upstream links.
 * The linked tutorial trees have no matching .gitmodules entries. */
export function reviewedSkillTutorials(repository: string, revision: string, prefix?: string): NonNullable<SkillMaterializationEvidence['omittedTutorials']> {
  if (repository.toLowerCase() !== 'https://github.com/mdbabumiamssm/llms-universal-life-science-and-clinical-skills-'
    || revision !== '9b94a3cde1d03e30639d2469d3d8672749898a8a' || prefix !== DATA_ANALYSIS_DIRECTORY) return []
  return Object.entries(DATA_ANALYSIS_TUTORIALS).map(([path, commit]) => ({ path: `${prefix}/tutorials/${path}`, revision: commit }))
}

export function safeSkillSourcePath(path: string, allowRoot = false): void {
  if (allowRoot && path === '') return
  if (path === '' || path.startsWith('/') || path.includes('\\') || /[\x00-\x1f\x7f]/.test(path)
      || path.split('/').some(part => part === '' || part === '.' || part === '..' || part.includes(':'))) {
    throw new Error('Skill source contains an unsafe path')
  }
}

export function verifySkillBlob(entry: SkillSourceEntry, bytes: Uint8Array, requireIdentity = false): void {
  if (entry.sha === undefined && !requireIdentity) return
  if (entry.sha === undefined || !/^[a-f0-9]{40}$/i.test(entry.sha)) throw new Error('Skill linked source lacks a fixed Git blob identity')
  const oid = createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex')
  if (oid !== entry.sha.toLowerCase()) throw new Error(`Skill bytes differ from the fixed Git blob: ${entry.path}`)
}

export function selectSkillManifest(paths: readonly string[], preferredDirectory?: string): string {
  const exact = preferredDirectory === undefined ? [] : paths.filter(path => posix.dirname(path) === preferredDirectory)
  const matches = exact.length === 0 ? paths : exact
  if (matches.length === 0) throw new Error('selected Skill directory has no regular SKILL.md')
  if (matches.length !== 1) throw new Error('multiple matching Skill manifests; select one by its exact directory')
  return matches[0]!
}

/** Expand only paths from one immutable Git tree; never create host symlinks. */
export async function resolveSkillMaterialization(initial: SkillSourceEntry[], requestedPrefix: string, options: {
  readBytes: (path: string) => Promise<Uint8Array>
  loadTree: () => Promise<SkillSourceEntry[]>
}): Promise<{ files: SkillMaterializedFile[]; evidence: SkillMaterializationEvidence; manifestBytes: Map<string, Uint8Array> }> {
  safeSkillSourcePath(requestedPrefix, true)
  let entries = initial
  let index = new Map(entries.map(entry => [entry.path, entry]))
  if (index.size !== entries.length) throw new Error('Skill fixed tree contains duplicate paths')
  let fullTreeLoaded = false
  const linkBytes = new Map<string, Uint8Array>()
  const manifestBytes = new Map<string, Uint8Array>()
  const links: SkillMaterializationEvidence['links'] = []
  async function fullTree(): Promise<void> {
    if (fullTreeLoaded) return
    entries = await options.loadTree()
    index = new Map(entries.map(entry => [entry.path, entry]))
    if (index.size !== entries.length) throw new Error('Skill fixed tree contains duplicate paths')
    fullTreeLoaded = true
  }
  const inDirectory = (path: string, prefix: string) => prefix === '' || path.startsWith(prefix + '/')
  const isDirectory = (path: string) => path === '' || entries.some(entry => inDirectory(entry.path, path))
  async function resolvePath(path: string, outputPath: string): Promise<string> {
    let current = path
    const seen = new Set<string>()
    for (let depth = 0; depth < 16; depth += 1) {
      safeSkillSourcePath(current, true)
      if (seen.has(current)) throw new Error('Skill symbolic link cycle')
      seen.add(current)
      const segments = current.split('/')
      const ancestor = segments.map((_, i) => segments.slice(0, i + 1).join('/')).find(candidate => {
        const mode = index.get(candidate)?.mode
        return mode === '120000' || mode === '160000'
      })
      if (ancestor === undefined) {
        if (!index.has(current) && !isDirectory(current)) throw new Error(`Skill symbolic link target is missing: ${current}`)
        return current
      }
      if (index.get(ancestor)?.mode === '160000') throw new Error('Skill source contains a submodule')
      await fullTree()
      const entry = index.get(ancestor)
      if (entry?.mode !== '120000') throw new Error('Skill symbolic link identity differs from the fixed tree')
      let bytes = linkBytes.get(ancestor)
      if (bytes === undefined) { bytes = await options.readBytes(ancestor); linkBytes.set(ancestor, bytes) }
      if (bytes.byteLength > 4096) throw new Error('Skill symbolic link target exceeds its size limit')
      verifySkillBlob(entry, bytes, true)
      const target = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (target === '' || target !== target.trim() || target.startsWith('/') || target.includes('\\') || /[\x00-\x1f\x7f:]/.test(target)) {
        throw new Error('Skill symbolic link target is unsafe')
      }
      const resolved = posix.normalize(posix.join(posix.dirname(ancestor), target))
      if (resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/')) throw new Error('Skill symbolic link escapes the repository')
      const targetPath = resolved === '.' ? '' : resolved
      links.push({ path: ancestor, target: targetPath, blob: entry.sha!, outputPath })
      const suffix = current.slice(ancestor.length).replace(/^\//, '')
      current = suffix === '' ? targetPath : posix.join(targetPath, suffix)
    }
    throw new Error('Skill symbolic link chain exceeds its depth limit')
  }
  const manifests = entries.filter(entry => /(?:^|\/)skill\.md$/i.test(entry.path) && inDirectory(entry.path, requestedPrefix))
  let manifest = index.get(selectSkillManifest(manifests.map(entry => entry.path), requestedPrefix || '.'))!
  let prefix = posix.dirname(manifest.path) === '.' ? '' : posix.dirname(manifest.path)
  // Contents API can follow a file symlink and return its target's SHA. A raw
  // byte mismatch triggers a lookup in the actual immutable tree before use.
  if (manifest.mode !== '120000' && manifest.sha !== undefined) {
    const bytes = await options.readBytes(manifest.path)
    try { verifySkillBlob(manifest, bytes); manifestBytes.set(manifest.path, bytes) }
    catch {
      await fullTree()
      const fixed = index.get(manifest.path)
      if (fixed === undefined) throw new Error('Skill manifest is absent from the fixed tree')
      manifest = fixed
    }
  }
  if (manifest.mode === '120000') {
    await fullTree()
    const physical = entries.filter(entry => inDirectory(entry.path, prefix))
    if (physical.length !== 1 || physical[0]?.path !== manifest.path) throw new Error('Skill symbolic manifest has local overrides; cannot replace its package')
    const resolved = await resolvePath(manifest.path, 'SKILL.md')
    const target = index.get(resolved)
    if (target === undefined || !['100644', '100755'].includes(target.mode) || !/(?:^|\/)skill\.md$/i.test(resolved)) throw new Error('Skill symbolic manifest target is not a regular SKILL.md')
    prefix = posix.dirname(resolved) === '.' ? '' : posix.dirname(resolved)
  }
  const files: SkillMaterializedFile[] = []
  const outputNames = new Set<string>()
  async function walk(path: string, outputPath: string, ancestors: Set<string>): Promise<void> {
    const resolved = await resolvePath(path, outputPath)
    const entry = index.get(resolved)
    if (entry !== undefined && entry.mode !== '040000') {
      if (!['100644', '100755'].includes(entry.mode)) throw new Error('Skill source contains an unsupported Git entry')
      safeSkillSourcePath(outputPath)
      const key = outputPath.toLowerCase()
      if (outputNames.has(key)) throw new Error('Skill materialization contains colliding output paths')
      outputNames.add(key)
      if (fullTreeLoaded && entry.sha === undefined) throw new Error('Skill linked source lacks a fixed Git blob identity')
      files.push({ ...entry, outputPath })
      if (files.length > SKILL_MAX_FILES) throw new Error('Skill exceeds the file-count limit')
      return
    }
    if (ancestors.has(resolved)) throw new Error('Skill symbolic directory link cycle')
    if (ancestors.size > 64) throw new Error('Skill directory expansion exceeds its depth limit')
    const next = new Set(ancestors).add(resolved)
    const sourcePrefix = resolved === '' ? '' : resolved + '/'
    const children = [...new Set(entries.filter(item => item.path.startsWith(sourcePrefix)).map(item => item.path.slice(sourcePrefix.length).split('/')[0]!))].sort()
    for (const child of children) {
      const output = outputPath === '' ? child : `${outputPath}/${child}`
      if (SKILL_IGNORED_DIRECTORIES.has(child) || isOptionalSkillDataset(child)) continue
      await walk(sourcePrefix + child, output, next)
    }
  }
  await walk(prefix, '', new Set())
  if (!files.some(file => /^skill\.md$/i.test(file.outputPath))) throw new Error('selected Skill directory has no regular SKILL.md')
  return { files, evidence: { requestedSubpath: requestedPrefix, resolvedSubpath: prefix, links }, manifestBytes }
}
