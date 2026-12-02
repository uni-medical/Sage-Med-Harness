// LOCKED: false
import assert from 'node:assert/strict'
import {basename, dirname, join, resolve} from 'node:path'
import type {Stats} from 'node:fs'
import {pathToFileURL} from 'node:url'
import {access, lstat, mkdir, open, readdir, unlink} from 'node:fs/promises'
import {assertIntakePath, readIntakeFile, withIntakeFileLock} from '../entry/entry-intake-state.js'
import {loadCliCapabilityRegistry as loadCapabilityRegistry} from '../catalog/cli-inventory.js'
import {validateMetaHarness} from '../metaharness/meta-harness-cli.js'
import {loadCliEntryIndex as loadEntryIndex} from '../catalog/cli-inventory.js'
import {atomicWrite} from '../metaharness/store.js'
import {parseUnambiguousJson} from '../metaharness/manifest.js'

interface InstalledToolEntry {entryId: string; name: string; source: string; revision: string; installationId: string}
interface MountedTool {asset: Record<string, unknown>; verify(): Promise<void>; execute(args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>}
interface InstalledRuntime {
  loadInstalledInventory(path: string): Promise<{entries: InstalledToolEntry[]; installationRoots: string[]}>
  InstalledCapabilities: new (scaffolds: unknown, config: unknown, directory: string) => {mount(id: string, signal: AbortSignal): Promise<MountedTool>; close(): Promise<void>}
}

/** 数据：已部署的 08 路径；算法：加载原安装核验与运行适配器，不复制 MCP/CLI 执行实现。 */
export async function loadInstalledToolRuntime(root: string): Promise<InstalledRuntime> {
  const manifest = resolve(root, 'dist/src/infrastructure/inventory/manifest.js'), capabilities = resolve(root, 'dist/src/infrastructure/inventory/capabilities.js')
  try {await access(manifest); await access(capabilities)} catch {throw Error('08 installed runtime is not built; supply --runtime-root pointing to the existing built agent-layer deployment')}
  const [one, two] = await Promise.all([import(pathToFileURL(manifest).href), import(pathToFileURL(capabilities).href)])
  assert(typeof one.loadInstalledInventory === 'function' && typeof two.InstalledCapabilities === 'function', 'invalid installed runtime exports')
  return {loadInstalledInventory: one.loadInstalledInventory, InstalledCapabilities: two.InstalledCapabilities}
}

/** 数据：明确选择的已安装 Entry 与参数；算法：原适配器复核摘要、挂载并执行，使用后关闭，保存实际结果或失败。 */
export async function executeInstalledTool(options: {manifestPath: string; entryId: string; input: Record<string, unknown>; directory: string; runtimeRoot: string; nodeModules: string; environment: string[]; timeoutMs: number; harnessPath?: string; outputPath?: string}) {
  const runtime = await loadInstalledToolRuntime(options.runtimeRoot), manifest = await runtime.loadInstalledInventory(options.manifestPath)
  let selected = manifest.entries.find(e => e.entryId === options.entryId)
  if (options.harnessPath) {
    const h = validateMetaHarness(JSON.parse((await readIntakeFile(resolve(options.harnessPath), false, 16 * 1024 * 1024))!.toString('utf8')), await loadCapabilityRegistry())
    assert(h.entryIds.includes(options.entryId), 'Entry is not selected by Harness')
    const product = (await loadEntryIndex()).entries.find(e => e.id === options.entryId)
    assert(product, 'unknown Harness Entry')
    const candidates = manifest.entries.filter(e => e.source === product.source.repository && e.revision === product.source.revision && e.name === (product.sourceName ?? product.name))
    assert(candidates.length === 1, 'Harness Entry has no unique exact-source installed binding')
    selected = candidates[0]
    const installed = h.installations.find(row => row.entryId === product.id)
    if (installed) assert(installed.outcome.installationId === selected!.installationId, 'Harness installation receipt differs from installed manifest')
  }
  assert(selected, 'Entry is absent from installed manifest')
  const directory = resolve(options.directory), binding = selected
  const lock = join(dirname(directory), '.' + basename(directory) + '.dsh-med-tool.lock')
  return withIntakeFileLock(lock, async assertOwned => {
    await assertIntakePath(directory)
    await mkdir(directory, {recursive: true})
    assert((await readdir(directory)).length === 0, 'single-tool working directory must be empty')
    const outputPath = options.outputPath ? resolve(options.outputPath) : resolve(directory, 'execution.json')
    const signal = AbortSignal.timeout(options.timeoutMs), startedAt = new Date().toISOString()
    const identity = {_locked: false, kind: 'dsh-med-single-tool-execution', entryId: options.entryId, startedAt, taskVerification: 'not-assessed'}
    await assertIntakePath(outputPath)
    const reserved = await open(outputPath, 'wx', 0o600).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('execution output already exists: ' + outputPath, {cause:error})
      throw error
    })
    let attestation: Stats | undefined
    try {
      try {
        attestation = await reserved.stat()
        await reserved.writeFile(JSON.stringify({...identity,status:'running'}) + '\n')
      } finally {await reserved.close()}
    } catch (error) {
      if (attestation) {
        try {
          await assertOwned()
          const current = await lstat(outputPath)
          if (current.dev === attestation.dev && current.ino === attestation.ino) await unlink(outputPath)
        } catch (cleanupError) {
          if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw new AggregateError([error,cleanupError], 'Could not clean up the initial execution receipt', {cause:error})
          }
        }
      }
      throw error
    }
    assert(attestation, 'missing execution output reservation')
    const identityOnDisk = attestation

    let provider: InstanceType<InstalledRuntime['InstalledCapabilities']> | undefined
    let result: (typeof identity & {status: 'executed'; installedEntryId: string; installationId: string; input: Record<string, unknown>; definition: Record<string, unknown>; actual: unknown}) | undefined
    let contents: string | undefined
    let failure: {error: unknown} | undefined
    let cleanup: {error: unknown} | undefined
    try {
      signal.throwIfAborted()
      provider = new runtime.InstalledCapabilities({manifest}, {dshNodeModules: options.nodeModules, passEnvironment: options.environment, timeoutMs: options.timeoutMs}, directory)
      const mounted = await provider.mount(binding.entryId, signal)
      await mounted.verify()
      signal.throwIfAborted()
      const actual = await mounted.execute(options.input, signal)
      const executed = {...identity,status:'executed' as const,installedEntryId:binding.entryId,installationId:binding.installationId,input:options.input,definition:mounted.asset,actual}
      contents = JSON.stringify(executed, null, 2) + '\n'
      result = executed
    } catch (error) {failure = {error}}
    try {await provider?.close()} catch (error) {cleanup = {error}}
    const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)
    const error = failure ?? cleanup
    const report = error ? {...identity,...result,status:'failed',error:errorMessage(error.error),...(cleanup ? {cleanupError:errorMessage(cleanup.error)} : {})} : result!
    try {
      await atomicWrite(outputPath, error ? JSON.stringify(report, null, 2) + '\n' : contents!, async () => {
        await assertOwned()
        const current = await lstat(outputPath)
        assert(current.dev === identityOnDisk.dev && current.ino === identityOnDisk.ino, 'execution output reservation changed')
      })
    } catch (writeError) {
      if (error) throw new AggregateError([error.error,writeError], errorMessage(error.error) + '. Could not save execution report', {cause:error.error})
      throw writeError
    }
    if (error) throw error.error
    return {...report, artifactPath: outputPath}
  })
}

/** 数据：run tool 的显式参数；算法：验证参数后交给同一安装运行适配器，兼容 execute tool。 */
export async function installedToolCommand(args: string[]): Promise<void> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {process.stdout.write('dsh-med run tool --installed-manifest FILE --entry ID --args FILE --workdir EMPTY_DIR [--harness FILE --runtime-root DIR --dsh-node-modules DIR --pass-env NAME,NAME --timeout-ms N --out FILE] [--json]\n'); return}
  const options = new Map<string, string>()
  for (let n = 0; n < args.length; n++) {
    const key = args[n]!
    if (key === '--json') continue
    if (!['--installed-manifest', '--entry', '--args', '--workdir', '--harness', '--runtime-root', '--dsh-node-modules', '--pass-env', '--timeout-ms', '--out'].includes(key) || options.has(key)) throw Error('unknown or duplicate execute tool option: ' + key)
    const value = args[++n]; if (!value || value.startsWith('--')) throw Error(key + ' requires a value'); options.set(key, value)
  }
  for (const key of ['--installed-manifest', '--entry', '--args', '--workdir']) assert(options.has(key), 'execute tool requires ' + key)
  const raw = parseUnambiguousJson((await readIntakeFile(resolve(options.get('--args')!), false, 1024 * 1024))!.toString('utf8'))
  assert(raw && typeof raw === 'object' && !Array.isArray(raw), 'tool arguments must be a JSON object')
  const timeout = options.get('--timeout-ms') ?? '120000'
  assert(/^\d+$/.test(timeout) && Number.isSafeInteger(Number(timeout)) && Number(timeout) > 0 && Number(timeout) <= 2_147_483_647, 'invalid tool timeout')
  const environment = options.get('--pass-env')?.split(',') ?? []
  assert(environment.every(name => /^[A-Z][A-Z0-9_]*$/.test(name)), 'invalid environment name')
  assert(options.has('--runtime-root'), 'execute tool requires --runtime-root (the checked-out component runtime)')
  const runtimeRoot = resolve(options.get('--runtime-root')!)
  const result = await executeInstalledTool({manifestPath: options.get('--installed-manifest')!, entryId: options.get('--entry')!, input: raw as Record<string, unknown>, directory: options.get('--workdir')!, runtimeRoot, nodeModules: options.get('--dsh-node-modules') ?? resolve(runtimeRoot, 'node_modules'), environment, timeoutMs: Number(timeout), ...(options.has('--harness') ? {harnessPath: options.get('--harness')!} : {}), ...(options.has('--out') ? {outputPath: options.get('--out')!} : {})})
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}
