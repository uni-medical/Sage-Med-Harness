// LOCKED: false
import assert from 'node:assert/strict'
import {lstat, mkdir, readdir, rename, rm, writeFile} from 'node:fs/promises'
import {dirname, join, resolve} from 'node:path'
import {homedir} from 'node:os'
import {parse} from 'yaml'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {assertIntakePath, readIntakeFile} from '../../core/shared/fs-lock.js'
import type {UserEntry} from '../../core/catalog/user-inventory.js'
import type {InstallOptions, InstallPlan} from '../../core/installer/engine/index.js'

export interface GeneratedSkillArtifact {
  schemaVersion: 1; entryId: string; entryVersion: string
  name: string; description: string; files: Array<{path: string; content: string; encoding?: 'base64'}>; digest: string
}

/** 数据：固定材料；算法：按显式编码还原字节，不将图像按 UTF-8 改写。 */
function fileBytes(file: GeneratedSkillArtifact['files'][number]): Buffer {return Buffer.from(file.content, file.encoding ?? 'utf8')}

/** 数据：冻结的新增 Skill 材料；算法：验证路径、完整文件集和 DSH frontmatter，按实际字节固定安装制品。 */
export function generatedSkillArtifact(row: Pick<UserEntry, 'id' | 'version' | 'entry' | 'materials'>): GeneratedSkillArtifact {
  assert(row.entry.type === 'skill' && /^skill:user\/added\/[a-f0-9]{24}$/.test(row.id) && /^[a-f0-9]{64}$/.test(row.version), 'invalid generated Skill identity')
  const files = row.materials.map(file => ({path: file.source, content: file.content, ...(file.encoding ? {encoding: file.encoding} : {})})).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  assert(files.length > 0 && files.length <= 200 && new Set(files.map(file => file.path)).size === files.length, 'generated Skill requires unique material files')
  for (const file of files) {
    assert(typeof file.path === 'string' && file.path.length <= 1000 && !/[\\:\u0000-\u001f]/.test(file.path) && file.path.split('/').every(part => part && part !== '.' && part !== '..' && part !== '.dsh-med-owner.json'), 'unsafe generated Skill material path')
    assert(typeof file.content === 'string' && Buffer.byteLength(file.content) <= 8 * 1024 * 1024, 'generated Skill file too large')
    assert(file.encoding === undefined || file.encoding === 'base64' && fileBytes(file).toString('base64') === file.content, 'invalid generated Skill material encoding')
  }
  assert(Buffer.byteLength(JSON.stringify(files)) <= 16 * 1024 * 1024, 'generated Skill bundle too large')
  const manifest = files.find(file => file.path === 'SKILL.md')
  assert(manifest, 'generated Skill has no SKILL.md')
  assert(!manifest.encoding, 'SKILL.md must be UTF-8 text')
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(manifest.content)
  assert(match, 'SKILL.md requires valid name/description frontmatter')
  const metadata = parse(match[1]!) as Record<string, unknown>
  assert(metadata && typeof metadata === 'object' && !Array.isArray(metadata) && typeof metadata.name === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(metadata.name) && metadata.name.length <= 64, 'invalid generated Skill name')
  assert(typeof metadata.description === 'string' && metadata.description.trim() && metadata.description.length <= 4000, 'invalid generated Skill description')
  const body = {schemaVersion: 1 as const, entryId: row.id, entryVersion: row.version, name: metadata.name, description: metadata.description, files}
  return {...body, digest: snapshotDigest(body)}
}

/** 数据：固定制品；算法：用完整内容摘要生成可重新安装的独立来源，不把本地材料假称为 Git commit。 */
export function generatedSkillSource(artifact: GeneratedSkillArtifact): string {
  return 'user-skill:' + artifact.entryId.split('/').at(-1)! + '@' + artifact.digest
}

/** 数据：来源和可移植制品；算法：按相同校验重新计算摘要，拒绝跨 Entry、内容替换与路径逃逸。 */
export function validateGeneratedSkillArtifact(input: string, value: GeneratedSkillArtifact): GeneratedSkillArtifact {
  assert(value && value.schemaVersion === 1 && Array.isArray(value.files), 'invalid generated Skill artifact')
  const rebuilt = generatedSkillArtifact({id: value.entryId, version: value.entryVersion, entry: {type: 'skill'} as UserEntry['entry'], materials: value.files.map(file => ({source: file.path, content: file.content, ...(file.encoding ? {encoding: file.encoding} : {})}))})
  assert(snapshotDigest(rebuilt) === snapshotDigest(value) && generatedSkillSource(rebuilt) === input, 'generated Skill artifact digest/source mismatch')
  return rebuilt
}

/** 数据：来源及安装参数；算法：优先读取调用方携带的固定制品，否则只读取本地用户集合对应材料。 */
export async function resolveGeneratedSkill(input: string, options: InstallOptions): Promise<GeneratedSkillArtifact> {
  assert(/^user-skill:[a-f0-9]{24}@[a-f0-9]{64}$/.test(input), 'invalid generated Skill source')
  if (options.generatedSkillArtifact) return validateGeneratedSkillArtifact(input, options.generatedSkillArtifact)
  const {loadUserInventory} = await import('../../core/catalog/user-inventory.js')
  const row = (await loadUserInventory()).entries.find(row => row.id === 'skill:user/added/' + input.slice(11, 35))
  assert(row, 'generated Skill is not in this inventory; supply its pinned artifact')
  return validateGeneratedSkillArtifact(input, generatedSkillArtifact(row))
}

/** 数据：固定来源与目标环境；算法：离线准备安装计划，制品摘要而非虚构 Git 来源绑定文件。 */
export async function planGeneratedSkill(input: string, options: InstallOptions): Promise<InstallPlan> {
  assert(!options.type || options.type === 'skill', 'generated Skill source requires type skill')
  assert(!options.profile || /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(options.profile), 'invalid generated Skill Profile name')
  assert(!options.bin && !options.asset && !options.entrypoint && !options.version && !options.sha256 && options.stripComponents === undefined && !options.serverName && !options.headerBindings && !options.mcpToolSelection, 'non-Skill options are not supported by generated Skills')
  const artifact = await resolveGeneratedSkill(input, options)
  assert(!options.skill || options.skill === artifact.name, 'generated Skill selector differs from its manifest')
  const home = resolve(options.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'))
  return {type: 'skill', installability: 'ready', requestedSource: input, resolvedSource: input,
    ...(options.profile ? {profile: options.profile} : {}), destination: join(home, 'skills', artifact.name + '-' + artifact.digest.slice(0, 12)),
    verification: 'provider-metadata', requiresAllowUnreviewed: true,
    actions: ['install frozen generated Skill materials and verify every file'], warnings: ['Skill installation does not execute its scripts or verify external APIs.'],
    details: {providerKind: 'generated-skill', skill: artifact.name, sha256: artifact.digest, version: artifact.entryVersion},
  }
}

/** 数据：固定制品与安装目录；算法：原子安装完整材料并回读逐字节检查，已有目录仅允许完全一致的自有安装。 */
export async function installGeneratedSkill(plan: InstallPlan, options: InstallOptions, installationId: string): Promise<string> {
  const artifact = await resolveGeneratedSkill(plan.resolvedSource, options), target = plan.destination!
  await assertIntakePath(target)
  const owner = {_locked: false, schemaVersion: 1, installationId, source: plan.resolvedSource}
  const verify = async () => {
    const metadata = JSON.parse((await readIntakeFile(join(target, '.dsh-med-owner.json'), false))!.toString('utf8'))
    assert(snapshotDigest(metadata) === snapshotDigest(owner), 'generated Skill installation ownership changed')
    const paths: string[] = []
    const visit = async (directory: string, prefix = ''): Promise<void> => {
      for (const entry of await readdir(directory, {withFileTypes: true})) {
        assert(!entry.isSymbolicLink(), 'generated Skill installation contains a symlink')
        const path = prefix + entry.name
        if (entry.isDirectory()) await visit(join(directory, entry.name), path + '/')
        else {assert(entry.isFile(), 'generated Skill installation contains a special file'); paths.push(path)}
      }
    }
    await visit(target)
    assert(snapshotDigest(paths.sort()) === snapshotDigest([...artifact.files.map(file => file.path), '.dsh-med-owner.json'].sort()), 'generated Skill installation file set changed')
    for (const file of artifact.files) assert((await readIntakeFile(join(target, file.path), false, 8 * 1024 * 1024))!.equals(fileBytes(file)), 'generated Skill installed bytes differ: ' + file.path)
  }
  if (await readIntakeFile(join(target, '.dsh-med-owner.json'), true)) {await verify(); return target}
  assert(!(await lstat(target).catch(error => {if (error.code !== 'ENOENT') throw error; return undefined})), 'generated Skill target already exists without ownership')
  await mkdir(dirname(target), {recursive: true}); await assertIntakePath(target)
  const prepared = target + '.prepare-' + process.pid
  await mkdir(prepared)
  try {
    for (const file of artifact.files) {const path = join(prepared, file.path); await mkdir(dirname(path), {recursive: true}); await writeFile(path, fileBytes(file), {flag: 'wx'})}
    await writeFile(join(prepared, '.dsh-med-owner.json'), JSON.stringify(owner, null, 2) + '\n', {flag: 'wx'})
    await rename(prepared, target); await verify(); return target
  } finally {await rm(prepared, {recursive: true, force: true})}
}
