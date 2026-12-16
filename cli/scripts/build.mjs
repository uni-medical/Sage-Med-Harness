// LOCKED: false
import { spawnSync } from 'node:child_process'
import { rmSync, chmodSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { syncPaperPrompts } from './sync-paper-prompts.mjs'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const output = resolve(repositoryRoot, 'dist')
if (dirname(output) !== repositoryRoot) throw new Error('build output must be a direct child of the repository root')
syncPaperPrompts()
rmSync(output, { recursive: true, force: true })

const compiler = resolve(repositoryRoot, 'node_modules', 'typescript', 'bin', 'tsc')
const result = spawnSync(process.execPath, [compiler, '-p', resolve(repositoryRoot, 'tsconfig.json')], {
  cwd: repositoryRoot,
  stdio: 'inherit',
  windowsHide: true,
})
if (result.error !== undefined) throw result.error
// 数据：成功构建的两个 CLI 入口；算法：恢复可执行权限，使 npm 全局链接在重新构建后仍可直接调用。
if (result.status === 0) {
  for (const entrypoint of ['bin/sagemed-cli.js', 'bin/sagemed-cli-dev.js']) {
    chmodSync(resolve(output, entrypoint), 0o755)
  }
}
process.exitCode = result.status ?? 1
