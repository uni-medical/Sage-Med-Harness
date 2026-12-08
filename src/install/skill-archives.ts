import { createHash } from 'node:crypto'
import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { constants, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readIntakeFile } from '../entry/entry-intake-state.js'
import { extractCliZip } from './cli-zip.js'
import { safeSkillSourcePath } from './skill-source-paths.js'

interface SkillArchive {
  file: string
  sha256: string
  subpath: string
}

const sourceRoot = new URL('../../data/sources/', import.meta.url)
let reviewedArchives: Map<string, SkillArchive> | undefined
const sourceKey = (repository: string, revision: string, subpath: string): string => `${repository.toLowerCase()}\0${revision}\0${subpath}`

function loadSkillArchives(): Map<string, SkillArchive> {
  const data = JSON.parse(readFileSync(new URL('skill-archives.json', sourceRoot), 'utf8')) as { schemaVersion?: unknown; archives?: unknown } | null
  if (data?.schemaVersion !== 1 || !Array.isArray(data.archives)) throw new Error('Invalid reviewed Skill archive inventory')
  const archives = new Map<string, SkillArchive>()
  for (const raw of data.archives as unknown[]) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid reviewed Skill archive')
    const { repository, revision, file, sha256, subpaths } = raw as Record<string, unknown>
    if (typeof repository !== 'string' || !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)
      || typeof revision !== 'string' || !/^[a-f0-9]{40}$/.test(revision)
      || typeof file !== 'string' || !/^[a-z0-9][a-z0-9_-]*\.zip$/.test(file)
      || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)
      || !Array.isArray(subpaths) || subpaths.length === 0) throw new Error('Invalid reviewed Skill archive')
    for (const subpath of subpaths as unknown[]) {
      if (typeof subpath !== 'string') throw new Error('Invalid reviewed Skill archive subpath')
      safeSkillSourcePath(subpath)
      const key = sourceKey(repository, revision, subpath)
      if (archives.has(key)) throw new Error('Duplicate reviewed Skill archive source')
      archives.set(key, { file, sha256, subpath })
    }
  }
  return archives
}

export function reviewedSkillArchive(repository: string, revision: string, subpath?: string): SkillArchive | undefined {
  if (subpath === undefined) return undefined
  reviewedArchives ??= loadSkillArchives()
  return reviewedArchives.get(sourceKey(repository, revision, subpath))
}

/** Extract only from a digest-checked private copy. The normal Skill installer
 * audits and publishes the selected directory after this step. */
export async function materializeSkillArchive({ file, sha256, subpath }: SkillArchive, staging: string): Promise<string> {
  const source = fileURLToPath(new URL(`skill-archives/${file}`, sourceRoot))
  const bytes = await readIntakeFile(source, false, 16 * 1024 * 1024)
  if (bytes === undefined || createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('Packaged Skill archive differs from its reviewed digest')
  const privateArchive = join(staging, 'skill-source.zip')
  const extracted = join(staging, 'archived-skill-files')
  await writeFile(privateArchive, bytes, { flag: 'wx', mode: 0o600 })
  await mkdir(extracted)
  await extractCliZip(privateArchive, extracted, posix.join(subpath, 'SKILL.md'), 0)
  const selected = join(extracted, ...subpath.split('/'))
  await copyFile(join(extracted, 'LICENSE'), join(selected, 'LICENSE'), constants.COPYFILE_EXCL)
  return extracted
}
