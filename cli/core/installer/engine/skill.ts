// LOCKED: false

import { lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path'
import { stringify } from 'yaml'
import type { ComponentType } from '../../catalog/marketplace-types.js'
import { run } from '../../shared/process.js'
import { SKILL_IGNORED_DIRECTORIES, SKILL_MAX_FILES, SKILL_MAX_FILE_BYTES, SKILL_MAX_TOTAL_BYTES } from './skill-limits.js'
import { resolveSkillMaterialization, reviewedSkillTutorials, safeSkillSourcePath, selectSkillManifest, verifySkillBlob } from './skill-source-paths.js'
import { normalizeSkillManifest } from './skill-manifest.js'
import { repairPinnedSkillManifest } from './skill-manifest-repairs.js'
import { InstallPlan, ResolvedGithub } from './types.js'
import { defaultFetch, providerEnvironment, readVerifiedSourceBlob } from './shared.js'
import { isPythonProjectListing } from './python.js'
import { githubRawBytes, githubSelectedSkillEntries, githubTreeEntries, parseSourceExportTree, resolvedGithubFromPlan } from './github.js'

export function isSkillManifestName(name: string): boolean {
  return name.toLowerCase() === 'skill.md'
}

/** Skill directory names are not MCP identifiers: digits are valid on every supported OS. */
export function skillDirectoryName(value: string): string {
  const normalized = value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63)
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(normalized)
    || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(normalized)) {
    throw new Error(`cannot derive a safe Skill directory name from ${value}`)
  }
  return normalized
}

/** Canonicalize the sole root manifest in the installer's private publication directory. */
export async function prepareSkillManifest(directory: string, plan: InstallPlan): Promise<void> {
  const manifests = (await readdir(directory, { withFileTypes: true })).filter(entry => isSkillManifestName(entry.name))
  const manifest = manifests[0]
  if (manifests.length !== 1 || manifest?.isFile() !== true) {
    throw new Error('Selected Skill directory must contain exactly one regular SKILL.md')
  }
  const original = join(directory, manifest.name)
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(original))
  const repair = repairPinnedSkillManifest(source, {
    repository: plan.details.repository,
    revision: plan.revision,
    path: posix.join(plan.details.skillSourceMaterialization?.resolvedSubpath ?? plan.details.subpath ?? '.', manifest.name),
  })
  const name = plan.details.skillManifestName
  const description = plan.details.skillManifestDescription
  const reviewed = name !== undefined && description !== undefined ? { name, description } : undefined
  const normalized = normalizeSkillManifest(repair.content, basename(plan.destination!), reviewed)
  const canonical = join(directory, 'SKILL.md')
  if (manifest.name !== 'SKILL.md') {
    // A temporary name in the owned publication directory also works on case-insensitive filesystems.
    const temporary = join(dirname(directory), 'original-skill-manifest')
    await rename(original, temporary)
    await rename(temporary, canonical)
  }
  if (normalized.content !== source) await writeFile(canonical, normalized.content, 'utf8')
  plan.details.skillRuntimeName = normalized.name
  if (repair.reason !== undefined) plan.warnings.push('Applied reviewed Skill manifest repair. ' + repair.reason)
  if (manifest.name !== 'SKILL.md' || normalized.content !== source) {
    plan.warnings.push('Normalized SKILL.md for DSH using runtime name ' + normalized.name)
  }
}

export async function collectSkillFiles(root: string): Promise<{ count: number; bytes: number }> {
  const rootInfo = await lstat(root)
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('Skill root must be a real directory')
  let count = 0
  let bytes = 0
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && SKILL_IGNORED_DIRECTORIES.has(entry.name)) continue
      const path = join(directory, entry.name)
      const info = await lstat(path)
      if (info.isSymbolicLink()) throw new Error(`Skill contains a symbolic link: ${relative(root, path)}`)
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile()) {
        count += 1
        bytes += info.size
        if (info.size > SKILL_MAX_FILE_BYTES) throw new Error(`Skill file exceeds ${SKILL_MAX_FILE_BYTES / 1024 / 1024} MiB: ${relative(root, path)}`)
        if (count > SKILL_MAX_FILES || bytes > SKILL_MAX_TOTAL_BYTES) throw new Error('Skill exceeds the file-count or size limit')
      } else throw new Error(`Skill contains an unsupported filesystem entry: ${relative(root, path)}`)
    }
  }
  await visit(root)
  return { count, bytes }
}

export async function materializeGithubSkill(source: ResolvedGithub, plan: InstallPlan, destination: string, fetcher: typeof fetch, maxHttpFiles?: number): Promise<string> {
  const rawSubpath = plan.details.subpath?.replace(/\\/g, '/')
  const requestedSubpath = rawSubpath === '.' ? '' : rawSubpath
  const omittedTutorials = reviewedSkillTutorials(source.repositoryUrl, source.revision, requestedSubpath)
  const tree = requestedSubpath !== undefined && omittedTutorials.length === 0
    ? await githubSelectedSkillEntries(fetcher, source, requestedSubpath === '.' ? '' : requestedSubpath)
    : await githubTreeEntries(fetcher, source)
  const omissions = new Map(omittedTutorials.map(item => [item.path, item.revision]))
  for (const [path, commit] of omissions) {
    const entry = tree.find(item => item.path === path)
    if (entry?.mode !== '160000' || entry.sha !== commit) throw new Error('reviewed tutorial link differs from the fixed Skill source')
  }
  const entries = tree.filter(entry => !omissions.has(entry.path))
  let prefix = requestedSubpath ?? ''
  safeSkillSourcePath(prefix, true)
  const skillManifests = entries.filter(entry => isSkillManifestName(basename(entry.path)))
  if (requestedSubpath === undefined) {
    const matching = plan.details.skill === undefined ? skillManifests : skillManifests.filter(entry => entry.path.split('/').at(-2) === plan.details.skill)
    if (matching.length === 0) throw new Error('repository contains no uniquely selectable SKILL.md; pass --skill <directory-name>')
    const chosen = selectSkillManifest(matching.map(entry => entry.path), plan.details.skill === undefined ? '.' : undefined)
    prefix = isSkillManifestName(chosen) ? '' : chosen.replace(/\/[^/]+$/i, '')
  }
  const materialized = await resolveSkillMaterialization(entries, prefix, {
    readBytes: path => githubRawBytes(fetcher, source, path),
    loadTree: () => omissions.size === 0 ? githubTreeEntries(fetcher, source) : Promise.resolve(entries),
  })
  if (maxHttpFiles !== undefined && materialized.files.length > maxHttpFiles) {
    throw new Error(`skill-exceeds-http-file-threshold:${materialized.files.length}`)
  }
  plan.details.skillSourceMaterialization = { ...materialized.evidence, ...(omissions.size === 0 ? {} : { omittedTutorials }) }
  if (omissions.size > 0) plan.warnings.push('The installed Skill retains its tutorial index with links to the external tutorial repositories.')
  let bytes = 0
  const files = materialized.files
  const concurrency = Math.min(8, Math.max(1, files.length))
  let nextIndex = 0
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (nextIndex < files.length) {
      const entry = files[nextIndex++]!
      const info = materialized.manifestBytes.get(entry.path) ?? await githubRawBytes(fetcher, source, entry.path)
      verifySkillBlob(entry, info, materialized.evidence.links.length > 0)
      bytes += info.byteLength
      if (bytes > SKILL_MAX_TOTAL_BYTES) throw new Error('Skill exceeds the total size limit')
      const relativePath = entry.outputPath
      safeSkillSourcePath(relativePath)
      const target = join(destination, relativePath)
      await mkdir(resolve(target, '..'), { recursive: true })
      await writeFile(target, info, { flag: 'wx' })
    }
  }))
  return destination
}

export async function findSkill(repo: string, plan: InstallPlan): Promise<string> {
  const declaredSubpath = plan.details.subpath
  let root = repo
  if (declaredSubpath !== undefined) {
    const candidate = resolve(repo, declaredSubpath)
    if (candidate !== repo && !candidate.startsWith(`${repo}${sep}`)) throw new Error('Skill subpath escapes the repository')
    let cursor = repo
    for (const segment of declaredSubpath === '.' ? [] : declaredSubpath.split('/')) {
      cursor = join(cursor, segment)
      if ((await lstat(cursor).catch(() => undefined))?.isSymbolicLink() === true) throw new Error('selected Skill path contains a symbolic link')
    }
    const candidateInfo = await lstat(candidate).catch(() => undefined)
    if (candidateInfo?.isDirectory() !== true || candidateInfo.isSymbolicLink()) throw new Error('selected Skill root must be a real directory')
    const resolvedCandidate = await realpath(candidate)
    const resolvedRepo = await realpath(repo)
    if (resolvedCandidate !== resolvedRepo && !resolvedCandidate.startsWith(`${resolvedRepo}${sep}`)) throw new Error('Skill subpath resolves outside the repository')
    root = candidate
  }
  const requested = declaredSubpath === undefined ? plan.details.skill : undefined
  const matches: string[] = []
  async function visit(directory: string, depth: number): Promise<void> {
    if (depth > 8) return
    for (const entry of await readdir(directory, {withFileTypes: true})) {
      const path = join(directory, entry.name)
      if (entry.isDirectory() && !SKILL_IGNORED_DIRECTORIES.has(entry.name)) await visit(path, depth + 1)
      if (entry.isFile() && isSkillManifestName(entry.name) && (requested === undefined || basename(directory) === requested)) {
        matches.push(relative(root, path).split(sep).join('/'))
      }
    }
  }
  await visit(root, 0)
  return dirname(join(root, selectSkillManifest(matches, requested === undefined ? '.' : undefined)))
}

/** 数据：已固定的 Git 树和所选目录；算法：并发读取同 revision 的原文件并逐个核对 Git blob 摘要，绕开失效的 promisor 大包传输。 */
export async function materializeGitTreeOverHttp(plan: InstallPlan, repository: string, selected: string, paths: readonly string[], runner: typeof run): Promise<void> {
  const source = resolvedGithubFromPlan(plan)
  if (source === undefined) throw new Error('pinned source identity is missing')
  const listing = await runner(['git', '-C', repository, 'ls-tree', '-rz', '--full-tree', 'FETCH_HEAD', '--', ...paths], { cwd: repository, env: providerEnvironment(), timeoutMs: 60_000 })
  if (listing.exitCode !== 0) throw new Error('could not read pinned Git export tree: ' + listing.stderr.trim())
  const entries = parseSourceExportTree(listing.stdout, paths)
  if (entries.length === 0) throw new Error('pinned Git source selection is empty')
  if (plan.type === 'mcp') {
    const prefix = plan.details.subpath === undefined || plan.details.subpath === '.' ? '' : plan.details.subpath + '/'
    const names = entries.filter(entry => entry.path.startsWith(prefix)).map(entry => entry.path.slice(prefix.length))
    if (!sourceTreeHasInstallManifest(names, plan.type)) throw new Error('could not materialize pinned GitHub source: install manifest missing in selected MCP tree')
  }
  let cursor = 0
  const fetcher = defaultFetch()
  const copied = await Promise.allSettled(Array.from({ length: Math.min(8, entries.length) }, async () => {
    while (cursor < entries.length) {
      const entry = entries[cursor++]!
      const data = await readVerifiedSourceBlob(entry.sha, () => githubRawBytes(fetcher, source, entry.path))
      const target = join(selected, entry.path)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, data, { flag: 'wx', mode: entry.executable ? 0o755 : 0o644 })
    }
  }))
  const failed = copied.find((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failed !== undefined) throw failed.reason
  await writeFile(join(dirname(selected), 'source-export-receipt.json'), JSON.stringify({ _locked: false, repository: plan.details.repository,
    revision: plan.revision, transport: 'git-tree-and-verified-raw-files', entries }, null, 2) + '\n')
}

/** Git may turn symbolic links into regular pointer files on Windows. */
export function assertRegularSkillGitExport(tree: string): void {
  let entryCount = 0
  for (const record of tree.split('\0')) {
    if (record === '') continue
    const match = /^([0-7]{6}) (blob|commit) ([a-f0-9]{40})\t(.+)$/s.exec(record)
    if (match === null) throw new Error('Skill Git export has invalid fixed-tree metadata')
    entryCount += 1
    if (!['100644', '100755'].includes(match[1]!) || match[2] !== 'blob') {
      throw new Error('Skill Git export requires fixed-tree link materialization')
    }
  }
  if (entryCount === 0) throw new Error('Skill Git export has empty fixed-tree metadata')
}

export function sourceTreeHasInstallManifest(names: readonly string[], type?: ComponentType): boolean {
  if (type === 'skill') return names.some(isSkillManifestName)
  return isPythonProjectListing(names) || names.includes('package.json') || names.includes('Cargo.toml')
}
