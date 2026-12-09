// LOCKED: false
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

interface Identity {
  type: string
  revision?: string | undefined
  details: { providerKind?: string; repository?: string; packageName?: string; version?: string; integrity?: string; entrypoint?: string; bin?: string }
}
const RECIPES = {
  biothings: { module: 'biothings_mcp/biothings_api.py', sha256: 'bafacd7bf56bdea81996fbf9218ac21963d3ef5002d836d5db1a7ea7c01050a0',
    from: '            action.add_success_fields(gene_found=True)\n            return result',
    to: '            if result is None:\n                raise ValueError("Gene lookup returned no result")\n            action.add_success_fields(gene_found=True)\n            return result' },
  gget: { module: 'gget_mcp/server_ext.py', sha256: '853f17e90de7cb99eb2f7eae742223e136879c414ac7a6c0d1ad63150a7e4f2e',
    from: '            result = gget.pdb(pdb_id=pdb_id, resource=resource, identifier=identifier, save=save)\n            return result',
    to: '            result = gget.pdb(pdb_id=pdb_id, resource=resource, identifier=identifier, save=save)\n            if result is None:\n                raise ValueError("PDB request returned no structure or metadata")\n            return result' },
} as const

// 数据：CLI固定来源及选定命令；算法：只选择观察到空成功结果的三项，不修改其他工具/分发。
function recipe(identity: Identity): typeof RECIPES[keyof typeof RECIPES] | undefined {
  if (identity.type !== 'cli') return undefined
  const d = identity.details, command = d.entrypoint ?? d.bin
  if (d.providerKind === 'pypi-cli') {
    if (d.packageName === 'biothings-mcp' && d.version === '0.1.6' && command === 'sse'
      && d.integrity === 'sha256:3714ce79d19f70dfefcf0ef4cd71ffd04fc60ca54d99aac45af78564b6b8e807') return RECIPES.biothings
    if (d.packageName === 'gget-mcp' && d.version === '0.3.1' && ['server', 'sse'].includes(command ?? '')
      && d.integrity === 'sha256:a7a4e28df2614d9e59940a269b36de9f4972a6c011c6b90090189219c6ff63bb') return RECIPES.gget
  }
  if (d.providerKind === 'github-pypi' && d.repository?.toLowerCase() === 'https://github.com/longevity-genie/biothings-mcp'
    && identity.revision === 'bbfb870f55ee18482200db8492915e59d70f5fe6' && d.packageName === 'biothings-mcp'
    && d.version === '0.1.6' && command === 'sse') return RECIPES.biothings
  if (d.providerKind === 'github-pypi' && d.repository?.toLowerCase() === 'https://github.com/longevity-genie/gget-mcp'
    && identity.revision === 'f3c63125e29954c20b3a81d1d5df70405ddf5896' && d.packageName === 'gget-mcp'
    && d.version === '0.3.1' && ['server', 'sse'].includes(command ?? '')) return RECIPES.gget
  return undefined
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

// 数据：实际修正配方；算法：配方本身的摘要参与Provider身份，旧原包不被就地覆盖。
export function pythonCliLookupRecipeKey(identity: Identity): string | undefined {
  const selected = recipe(identity)
  return selected === undefined ? undefined : 'lookup-empty-error-v1-' + digest(JSON.stringify(selected)).slice(0, 16)
}

// 数据：固定模块原文；算法：完整摘要一致且目标唯一时只增加None检查，原正常返回保持。
export function repairedPythonCliLookup(identity: Identity, original: string): string | undefined {
  const selected = recipe(identity)
  if (selected === undefined) return undefined
  if (digest(original) !== selected.sha256 || original.split(selected.from).length !== 2) throw new Error('reviewed CLI lookup module differs from its fixed source')
  return original.replace(selected.from, selected.to)
}

// 数据：托管venv、原模块及适配账本；算法：首次写入保留原文，复用只读核对，路径含链接或未知改动均拒绝。
export async function applyPythonCliLookupRepair(root: string, identity: Identity): Promise<void> {
  const selected = recipe(identity)
  if (selected === undefined) return
  const lib = join(root, 'venv', 'lib')
  const versions = await readdir(lib).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[]
    throw error
  })
  const sites = [join('venv', 'Lib', 'site-packages'), ...versions.filter(v => /^python3\.\d+$/.test(v)).map(v => join('venv', 'lib', v, 'site-packages'))]
  let target: string | undefined
  for (const site of sites) {
    const candidate = join(root, site, selected.module)
    let safe = true, current = root
    for (const segment of [site, selected.module].join('/').replaceAll('\\', '/').split('/')) {
      current = join(current, segment)
      const info = await lstat(current).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      })
      if (info === undefined) { safe = false; break }
      if (info.isSymbolicLink()) throw new Error('reviewed CLI lookup path contains a symbolic link')
    }
    if (safe) {
      if (target !== undefined) throw new Error('reviewed CLI lookup module is ambiguous')
      target = candidate
    }
  }
  if (target === undefined || !(await lstat(target)).isFile()) throw new Error('reviewed CLI lookup module is missing')
  const backup = join(root, 'dsh-med-lookup-original.py'), ledger = join(root, 'dsh-med-lookup-adaptation.json')
  const existing = await lstat(ledger).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (existing !== undefined && (!existing.isFile() || existing.isSymbolicLink())) throw new Error('reviewed CLI lookup ledger is unsafe')
  const backupInfo = await lstat(backup).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (backupInfo !== undefined && (!backupInfo.isFile() || backupInfo.isSymbolicLink())) throw new Error('reviewed CLI lookup backup is unsafe')
  const original = await readFile(existing === undefined ? target : backup, 'utf8')
  const adapted = repairedPythonCliLookup(identity, original)!
  const record = { recipe: pythonCliLookupRecipeKey(identity), path: selected.module, originalSha256: digest(original), adaptedSha256: digest(adapted) }
  if (existing !== undefined) {
    if (JSON.stringify(JSON.parse(await readFile(ledger, 'utf8'))) !== JSON.stringify(record) || await readFile(target, 'utf8') !== adapted) throw new Error('reviewed CLI lookup adaptation changed after installation')
    return
  }
  await writeFile(backup, original, { flag: 'wx' })
  await writeFile(target, adapted)
  await writeFile(ledger, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' })
}
