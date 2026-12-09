// LOCKED: false
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdir, mkdtemp, readdir, rename, rm, writeFile} from 'node:fs/promises'
import {join, resolve} from 'node:path'
import {assertIntakePath, readIntakeFile} from '../../core/shared/fs-lock.js'
import type {UserEntry} from '../../core/catalog/user-inventory.js'

/** 数据：固定用户 Entry；算法：源码按身份和内容版本定位，状态仍由同一 Inventory 与检查报告管理。 */
export function userPluginDirectory(row: UserEntry, root: string): string | undefined {
  if (row.entry.type !== 'dsh-plugin' || !row.materials.some(f => f.source === 'index.mjs')) return
  assert(/^dsh-plugin:user\/added\/[a-f0-9]{24}$/.test(row.id) && /^[a-f0-9]{64}$/.test(row.version), 'invalid local Plugin identity')
  return join(resolve(root), 'plugins', row.id.split('/').at(-1)!, row.version)
}

/** 数据：已冻结源码；算法：原子物化到正式数据目录，已有版本逐字核对，禁止覆盖漂移内容。 */
export async function materializeUserPlugin(row: UserEntry, root: string): Promise<string | undefined> {
  const directory = userPluginDirectory(row, root)
  if (!directory) return
  const files = row.materials.map(f => ({path: f.source, content: f.content})).sort((a,b) => a.path.localeCompare(b.path))
  assert(files.length >= 1 && files.length <= 4 && new Set(files.map(f => f.path)).size === files.length && files.every(f => ['index.mjs','tests.mjs','paper.json','checks.mjs'].includes(f.path)), 'invalid local Plugin source files')
  const manifest = {_locked: false, schemaVersion: 1, entryId: row.id, entryVersion: row.version, description: row.entry.description, harness: row.entry.harness ?? {role:'environment'}, inventory: '../../../index.json', files: files.map(f => ({path:f.path,sha256:createHash('sha256').update(f.content).digest('hex')}))}
  files.push({path:'manifest.json',content:JSON.stringify(manifest,null,2)+'\n'})
  await assertIntakePath(directory)
  const existing = await readIntakeFile(join(directory,'manifest.json'),true)
  if (existing) {
    assert.deepEqual((await readdir(directory)).sort(),files.map(f=>f.path).sort(),'local Plugin file set changed')
    for (const f of files) assert((await readIntakeFile(join(directory,f.path),false,8*1024*1024))!.toString()===f.content,'local Plugin source changed: '+f.path)
    return directory
  }
  const parent = resolve(directory,'..');await mkdir(parent,{recursive:true});await assertIntakePath(parent)
  const temporary = await mkdtemp(join(parent,'.plugin-'))
  try {for (const f of files) await writeFile(join(temporary,f.path),f.content,{flag:'wx'});await rename(temporary,directory)}
  finally {await rm(temporary,{recursive:true,force:true})}
  return directory
}
