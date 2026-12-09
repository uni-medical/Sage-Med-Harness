// LOCKED: false
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'

const REVISION = '29ec6f8c0101259dd58047cd473f1d3674f81142'
const MANIFEST = 'cebf6e02439318417c7cbbebdc970e74e4769ea2cb10eb793672cb3eb9bfdf5f'
const ORIGINAL = 'bf4585df2377d7d0e73a8e2586443e66a6f7b1e055d66a262bbb06d697244519'
const ADAPTED = '9764df06c6caa9f7cfc846cb53139b480b85bbe30dd93c2fc813076947e8a062'
const CHANGES = [
  ['        host="0.0.0.0",', '        host=os.environ.get("MCP_HOST", "0.0.0.0"),'],
  ['        port=8000,', '        port=int(os.environ.get("MCP_PORT", "8000")),'],
] as const
const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex')

// 数据：固定Togo来源和原HTTP命令；算法：把两处监听配置纳入独立缓存身份，stdio入口不适配。
export function togoHttpSourceRecipe(repository: string, revision: string, packageName: string, version: string, command?: string): string | undefined {
  if (repository.toLowerCase() !== 'https://github.com/dbcls/togomcp' || revision !== REVISION
    || packageName !== 'togo-mcp' || version !== '2.20.0' || command !== 'togo-mcp-server') return undefined
  return sha(JSON.stringify({ manifest: MANIFEST, original: ORIGINAL, adapted: ADAPTED, changes: CHANGES }))
}

// 数据：固定原main.py；算法：只让host/port接受可选环境配置，保留默认值、工具、代理信任和KEGG条件。
export function adaptedTogoHttpSource(original: string): string {
  if (sha(original) !== ORIGINAL) throw new Error('Togo HTTP source differs from its fixed revision')
  let adapted = original
  for (const [before, after] of CHANGES) {
    if (adapted.split(before).length !== 2) throw new Error('Togo HTTP source anchor changed')
    adapted = adapted.replace(before, after)
  }
  if (sha(adapted) !== ADAPTED) throw new Error('Togo HTTP adaptation differs from its reviewed recipe')
  return adapted
}

// 数据：受管根目录内的固定文件；算法：逐级拒绝符号链接，并核对完整字节摘要。
async function checkedFile(root: string, path: string, digest: string): Promise<string> {
  const base = resolve(root), target = resolve(base, path)
  if (!target.startsWith(base + sep)) throw new Error('Togo HTTP file escapes its managed root')
  let current = base
  if (!(await lstat(current)).isDirectory() || (await lstat(current)).isSymbolicLink()) throw new Error('Togo HTTP root is not a regular directory')
  for (const part of relative(base, target).split(sep)) {
    current = join(current, part)
    if ((await lstat(current)).isSymbolicLink()) throw new Error('Togo HTTP path contains a symbolic link')
  }
  if (!(await lstat(target)).isFile()) throw new Error('Togo HTTP source is not a regular file')
  const bytes = await readFile(target)
  if (sha(bytes) !== digest) throw new Error('Togo HTTP source checksum differs from its reviewed recipe')
  return bytes.toString('utf8')
}

// 数据：原源码与明确命令；算法：先核对两个原文件再修改构建副本，原manifest不改。
export async function prepareTogoHttpSource(repository: string, revision: string, selected: string, command?: string): Promise<Record<string, string> | undefined> {
  if (togoHttpSourceRecipe(repository, revision, 'togo-mcp', '2.20.0', command) === undefined) return undefined
  await checkedFile(selected, 'pyproject.toml', MANIFEST)
  const original = await checkedFile(selected, 'togo_mcp/main.py', ORIGINAL)
  await writeFile(join(selected, 'togo_mcp/main.py'), adaptedTogoHttpSource(original))
  return { policy: 'togo-http-listener-config-v1', manifestSha256: MANIFEST, originalSha256: ORIGINAL, adaptedSha256: ADAPTED }
}

// 数据：已安装Provider；算法：新装及复用都只核对已审main.py，不重写未知缓存。
export async function verifyTogoHttpInstalledSource(provider: string): Promise<void> {
  const lib = join(provider, 'venv', 'lib')
  const versions = (await readdir(lib).catch(() => [] as string[])).filter(n => /^python3\.\d+$/.test(n))
  const paths = ['venv/Lib/site-packages/togo_mcp/main.py', 'venv/lib/site-packages/togo_mcp/main.py',
    ...versions.map(v => `venv/lib/${v}/site-packages/togo_mcp/main.py`)]
  for (const path of paths) {
    const info = await lstat(join(provider, path)).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error })
    if (info === undefined) continue
    await checkedFile(provider, path, ADAPTED)
    return
  }
  throw new Error('Togo HTTP reviewed source is not installed')
}
