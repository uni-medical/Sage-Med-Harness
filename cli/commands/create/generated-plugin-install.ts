// LOCKED: false
import assert from 'node:assert/strict'
import {parseEntryHarness, type EntryHarness} from './entry-harness.js'
import {checkPluginSyntax, pairedControlIssue, passingControls, controlFailure, hasTestCases, missingTestCases, testFailureDetail, moduleDiagnostic} from './paper2plugin/tool-contract.js'
import {probeGeneratedMechanism, probeRuntime} from './generated-plugin-probe.js'
import {lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {stringify} from 'yaml'
import {assertIntakePath, readIntakeFile, withIntakeFileLock, withManagedProcessLock} from '../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {run} from '../../core/shared/process.js'
import {atomicWrite} from '../metaharness/store.js'
import type {UserEntry} from '../../core/catalog/user-inventory.js'
import type {InstallOptions, InstallPlan} from '../../core/installer/engine/index.js'

export interface GeneratedPluginArtifact {
  schemaVersion: 1; entryId: string; entryVersion: string; digest: string
  files: Array<{path: string; content: string}>
}
export class GeneratedPluginVerificationError extends Error {}
/** 数据：已冻结 Entry 材料；算法：只接受固定文件集合，按源码、测试和论文依据生成制品摘要。 */
export function generatedPluginArtifact(row: Pick<UserEntry, 'id' | 'version' | 'entry' | 'materials'>): GeneratedPluginArtifact {
  assert(row.entry.type === 'dsh-plugin' && /^dsh-plugin:user\/added\/[a-f0-9]{24}$/.test(row.id) && /^[a-f0-9]{64}$/.test(row.version), 'invalid generated Plugin identity')
  const files = row.materials.map(f => ({path: f.source, content: f.content})).sort((a, b) => a.path.localeCompare(b.path))
  assert(files.length >= 3 && files.length <= 4 && new Set(files.map(f => f.path)).size === files.length, 'invalid generated Plugin file set')
  for (const f of files) assert(['index.mjs', 'tests.mjs', 'checks.mjs', 'paper.json'].includes(f.path) && typeof f.content === 'string' && f.content.trim() && Buffer.byteLength(f.content) <= 4 * 1024 * 1024, 'invalid generated Plugin material')
  for (const required of ['index.mjs', 'tests.mjs', 'paper.json']) assert(files.some(f => f.path === required), 'missing ' + required)
  const evidence = JSON.parse(files.find(f => f.path === 'paper.json')!.content)
  assert(Array.isArray(evidence.materials) && evidence.materials.length > 0 && evidence.materials.length <= 6 && evidence.materials.every((m: {sha256?: string; text?: string}) => /^[a-f0-9]{64}$/.test(m.sha256 ?? '') && typeof m.text === 'string' && m.text.trim()), 'missing fixed paper evidence')
  if (evidence.harness !== undefined) parseEntryHarness(evidence.harness)
  assert(snapshotDigest(evidence.harness ?? null) === snapshotDigest(row.entry.harness ?? null), 'generated Plugin Harness metadata differs from frozen paper evidence')
  const body = {schemaVersion: 1 as const, entryId: row.id, entryVersion: row.version, files}
  return {...body, digest: snapshotDigest(body)}
}
/** 数据：固定源码制品；算法：从冻结论文依据读取装配声明，不接受安装时临时改写用途。 */
export function generatedPluginHarness(a: GeneratedPluginArtifact): EntryHarness | undefined {
  const value = JSON.parse(a.files.find(f => f.path === 'paper.json')!.content).harness
  return value === undefined ? undefined : parseEntryHarness(value)
}
/** 数据：固定制品；算法：生成独立于旧论文插件库的可安装来源。 */
export function generatedPluginSource(a: GeneratedPluginArtifact): string {return 'user-plugin:' + a.entryId.split('/').at(-1)! + '@' + a.digest}
/** 数据：携带制品和固定来源；算法：重建内容摘要并核对身份，供安装及可移植交付共用。 */
export function validateGeneratedPluginArtifact(source: string, a: GeneratedPluginArtifact): GeneratedPluginArtifact {
  const rebuilt = generatedPluginArtifact({id: a.entryId, version: a.entryVersion, entry: {type: 'dsh-plugin', ...(generatedPluginHarness(a) ? {harness: generatedPluginHarness(a)} : {})} as UserEntry['entry'], materials: a.files.map(f => ({source: f.path, content: f.content}))})
  assert(snapshotDigest(a) === snapshotDigest(rebuilt) && generatedPluginSource(rebuilt) === source, 'generated Plugin artifact/source mismatch')
  return rebuilt
}
/** 数据：来源与可选制品；算法：回读当前 Entry 或校验携带材料，拒绝来源及内容漂移。 */
export async function resolveGeneratedPlugin(source: string, options: InstallOptions = {}): Promise<GeneratedPluginArtifact> {
  const match = /^user-plugin:([a-f0-9]{24})@([a-f0-9]{64})$/.exec(source); assert(match, 'invalid generated Plugin source')
  let a = options.generatedPluginArtifact
  if (!a) {
    const row = (await (await import('../../core/catalog/user-inventory.js')).loadUserInventory()).entries.find(r => r.id === 'dsh-plugin:user/added/' + match[1])
    assert(row, 'generated Plugin is missing; supply its pinned artifact'); a = generatedPluginArtifact(row)
  }
  return validateGeneratedPluginArtifact(source, a)
}
/** 数据：固定来源和明确 Profile；算法：离线生成本地 Bundle 安装计划，不访问包仓库。 */
export async function planGeneratedPlugin(source: string, options: InstallOptions): Promise<InstallPlan> {
  assert(!options.type || options.type === 'dsh-plugin', 'generated Plugin requires type dsh-plugin')
  assert(options.profile && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(options.profile), 'generated Plugin requires an explicit Profile')
  const a = await resolveGeneratedPlugin(source, options), packageName = '@local/entry-' + a.digest.slice(0, 24)
  const home = resolve(options.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'))
  return {type: 'dsh-plugin', requestedSource: source, resolvedSource: source, profile: options.profile, destination: join(home, 'profiles', options.profile, 'node_modules', packageName), installability: 'ready', verification: 'provider-metadata', requiresAllowUnreviewed: true,
    actions: ['install pinned Plugin, execute tests and verify native Profile composition'], warnings: ['Installation and tests do not establish task accuracy.'], details: {providerKind: 'generated-plugin', packageName, sha256: a.digest, version: a.entryVersion}}
}

/** 数据：已落盘代码和独立检查；算法：不继承密钥，验证真实工具注册及非空测试，完整保留失败输出。 */
export async function verifyGeneratedPlugin(directory: string, harness?: EntryHarness, modules?: string, paired=false) {
  if (paired) {
    const {validateGeneratedPluginImports}=await import('./paper2plugin/index.js')
    const read=async (name:string)=>(await readIntakeFile(join(directory,name),false,8*1024*1024))!.toString('utf8')
    const [plugin,tests]=await Promise.all([read('index.mjs'),read('tests.mjs')])
    try {
      validateGeneratedPluginImports(plugin,tests)
      await checkPluginSyntax(plugin,tests)
      const issue=await pairedControlIssue(tests)
      if (issue) throw new Error(issue)
    }
    catch (error) {throw new GeneratedPluginVerificationError(error instanceof Error ? error.message : String(error))}
  }
  const {runtimePaths} = await import('../metaharness/runtime.js')
  modules ??= (await runtimePaths(await probeRuntime(directory))).modules
  const validator = pathToFileURL(join(modules, '@deepseek-ai/dsh-tools/lib/index.js')).href
  const probe = `const m=await import('./index.mjs');const names=[];if(!m.inject?.includes('tools')||typeof m.apply!=='function')throw Error('environment Plugin must register tools; declare --role for a mechanism Plugin');const {assertSupportedJsonSchema}=await import(${JSON.stringify(validator)});await m.apply({tools:{register(t){assertSupportedJsonSchema(t.output.schema);if(typeof t.execute!=='function'||typeof t.output.render!=='function'||typeof t.name!=='string'||!t.name||names.includes(t.name))throw Error('invalid tool registration');names.push(t.name)}}},{});if(!names.length)throw Error('no registered tools');console.log(JSON.stringify({toolNames:names}))`
  const electronNode = process.env.ELECTRON_RUN_AS_NODE === '1' || 'electron' in process.versions ? {ELECTRON_RUN_AS_NODE: '1'} : {}
  const env = {PATH: process.env.PATH, LANG: 'C.UTF-8', DSH_MED_PLUGIN_PATH: join(directory, 'index.mjs'), ...electronNode}
  const mechanism = harness && harness.role !== 'environment'
  const contract = mechanism ? await probeGeneratedMechanism(directory, modules, undefined, harness) : await run([process.execPath, '--input-type=module', '-e', probe], {cwd: directory, env, timeoutMs: 15000, maxOutputBytes: 1024 * 1024})
  const tests = await run([process.execPath, '--test', '--test-reporter=tap', 'tests.mjs'], {cwd: directory, env, timeoutMs: 60000, maxOutputBytes: 1024 * 1024})
  const checks = await readIntakeFile(join(directory, 'checks.mjs'), true) ? await run([process.execPath, '--test', '--test-reporter=tap', 'checks.mjs'], {cwd: directory, env, timeoutMs: 60000, maxOutputBytes: 1024 * 1024}) : null
  const passed = (r: typeof tests) => r.exitCode === 0 && hasTestCases(r.stdout)
  const controls = !paired || passingControls(tests.stdout)
  const report = {role: harness?.role ?? 'environment', validation: mechanism ? 'native-profile-self-check' : 'tool-registration-and-tests', observedAt: new Date().toISOString(), passed: contract.exitCode === 0 && controls && passed(tests) && (!checks || passed(checks)), contract, tests, checks}
  await atomicWrite(join(directory, 'verification.json'), JSON.stringify(report, null, 2) + '\n')
  // A failing node:test suite can also make the native probe exit non-zero.
  // Keep the first assertion and bounded context on other failing cases.
  const contractError = moduleDiagnostic(contract.stderr,directory).trim()
  const failure = [
    passed(tests) && !controls && controlFailure(tests.stdout),
    tests.exitCode === 0 && !passed(tests) && missingTestCases,
    tests.exitCode !== 0 && 'tests: ' + testFailureDetail(tests,directory,paired),
    contract.exitCode !== 0 && 'native contract (exit ' + contract.exitCode + '): ' +
      (contractError.slice(0, 1600) ||
        (passed(tests) ? moduleDiagnostic(contract.stdout,directory).slice(-1600) : 'see tests above')),
    checks && !passed(checks) && 'checks: ' + testFailureDetail(checks,directory),
  ].filter(Boolean).join('; ')
  if (!report.passed) throw new GeneratedPluginVerificationError('generated Plugin verification failed; ' + failure + '; see verification.json')
  const observed = mechanism ? contract.stdout.split('\n').find(line => line.startsWith('DSH_MED_PROBE:'))?.slice('DSH_MED_PROBE:'.length) : contract.stdout
  assert(observed, 'missing actual Plugin observation: ' + contractError.slice(-1600))
  return JSON.parse(observed).toolNames as string[]
}
function withGeneratedPluginProfileLock<T>(profile: string, operation: () => Promise<T>): Promise<T> {
  const guards = join(resolve(profile, '../..'), 'dsh-med', 'locks')
  return withManagedProcessLock(join(profile, '.dsh-med-install.lock'),
    () => withIntakeFileLock(join(profile, '.generated-plugin.lock'), operation), 0, guards)
}

async function existingPluginDirectory(path: string) {
  return await lstat(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
}

/** 数据：安装计划和归属编号；算法：校验自有文件，注册原生 Bundle，测试失败时恢复 Profile。 */
export async function installGeneratedPlugin(plan: InstallPlan, options: InstallOptions, installationId: string): Promise<string> {
  const a = await resolveGeneratedPlugin(plan.resolvedSource, options), directory = plan.destination!, profile = resolve(directory, '../../..')
  assert(directory === join(profile, 'node_modules', plan.details.packageName!), 'generated Plugin destination mismatch')
  const {nativeRows, runtimePaths} = await import('../metaharness/runtime.js')
  const runtimeSelection = await probeRuntime(resolve(options.cwd ?? process.cwd()))
  const runtime = await runtimePaths(runtimeSelection)
  await assertIntakePath(directory); await mkdir(profile, {recursive: true})
  return withGeneratedPluginProfileLock(profile, async () => {
    const harness = generatedPluginHarness(a)
    const rows = harness?.replaces?.length ? await nativeRows(runtimeSelection, 'sdk') : new Map<string, string>()
    const replacements = (harness?.replaces ?? []).map(name => {assert(rows.has(name), 'unknown native replacement ' + name); return {id: rows.get(name), disabled: true}})
    const owner = {installationId, source: plan.resolvedSource, digest: a.digest}
    const files = [...a.files, {path: 'package.json', content: JSON.stringify({name: plan.details.packageName, version: '1.0.0', type: 'module', dsh: {bundle: {patch: 'cordis.patch.yml'}}})},
      {path: 'cordis.patch.yml', content: '# LOCKED: false\n' + stringify([...replacements, {insert: [{id: 'entry-' + a.digest.slice(0, 24), name: pathToFileURL(join(directory, 'index.mjs')).href}]}])},
      {path: '.dsh-med-owner.json', content: JSON.stringify(owner)}]
    const marker = await readIntakeFile(join(directory, '.dsh-med-owner.json'), true)
    if (marker) {
      assert(snapshotDigest(JSON.parse(marker.toString())) === snapshotDigest(owner), 'generated Plugin ownership changed')
      const names = (await readdir(directory)).filter(n => n !== 'verification.json').sort()
      assert(snapshotDigest(names) === snapshotDigest(files.map(f => f.path).sort()), 'generated Plugin installed file set changed')
      for (const f of files) assert((await readIntakeFile(join(directory, f.path), false, 8 * 1024 * 1024))!.toString() === f.content, 'generated Plugin installed content changed')
    } else {
      assert(await existingPluginDirectory(directory) === undefined, 'generated Plugin target exists without ownership')
      await mkdir(dirname(directory), {recursive: true})
      const staging = await mkdtemp(join(dirname(directory), '.dsh-med-generated-'))
      try {
        for (const f of files) await writeFile(join(staging, f.path), f.content, {flag: 'wx'})
        assert(await existingPluginDirectory(directory) === undefined, 'generated Plugin target changed before publication')
        await rename(staging, directory)
      } finally {
        await rm(staging, {recursive: true, force: true})
      }
    }
    const evidence=JSON.parse(a.files.find(f=>f.path==='paper.json')!.content)
    plan.details.tools = await verifyGeneratedPlugin(directory, harness, runtime.modules, Boolean(evidence.mechanism))
    assert(snapshotDigest((await readdir(directory)).filter(n => n !== 'verification.json').sort()) === snapshotDigest(files.map(f => f.path).sort()), 'generated Plugin file set changed during verification')
    for (const f of files) assert((await readIntakeFile(join(directory, f.path), false, 8 * 1024 * 1024))!.toString() === f.content, 'generated Plugin changed during verification')
    const path = join(profile, 'package.json'), before = await readIntakeFile(path, true, 200000)
    const pkg = before ? JSON.parse(before.toString()) : {name: 'dsh-profile-' + plan.profile, private: true, dsh: {profile: {bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app']}}}
    assert(Array.isArray(pkg.dsh?.profile?.bundles), 'target must be a native DSH Profile')
    pkg.dsh.profile.bundles = [...new Set([...pkg.dsh.profile.bundles, plan.details.packageName])]
    await atomicWrite(path, JSON.stringify(pkg, null, 2) + '\n')
    try {
      const electronNode = process.env.ELECTRON_RUN_AS_NODE === '1' || 'electron' in process.versions ? {ELECTRON_RUN_AS_NODE: '1'} : {}
      const result = await run([process.execPath, runtime.bin, '--profile', plan.profile!, '--dump-config'], {cwd: profile, env: {PATH: process.env.PATH, LANG: 'C.UTF-8', DSH_HOME: resolve(profile, '../..'), ...electronNode}, timeoutMs: 60000, maxOutputBytes: 4 * 1024 * 1024})
      assert(result.exitCode === 0 && result.stdout.includes(pathToFileURL(join(directory, 'index.mjs')).href), 'generated Plugin native composition failed: ' + result.stderr.slice(-2000))
    } catch (e) {if (before) await atomicWrite(path, before.toString()); else await rm(path); throw e}
    return directory
  })
}
/** 数据：原安装回执；算法：只移除归属匹配的 Bundle 引用和目录，保留其他 Profile 配置。 */
export async function removeGeneratedPlugin(plan: InstallPlan, installedPath: string, installationId: string): Promise<void> {
  assert(typeof plan.details.sha256 === 'string' && /^[a-f0-9]{64}$/.test(plan.details.sha256) && plan.details.packageName === '@local/entry-' + plan.details.sha256.slice(0, 24), 'invalid generated Plugin receipt package')
  assert(/^user-plugin:[a-f0-9]{24}@[a-f0-9]{64}$/.test(plan.resolvedSource) && plan.resolvedSource.endsWith('@' + plan.details.sha256), 'invalid generated Plugin receipt source')
  assert(installedPath === plan.destination, 'generated Plugin receipt destination mismatch')
  await assertIntakePath(installedPath)
  const profile = resolve(installedPath, '../../..'), path = join(profile, 'package.json')
  assert(installedPath === join(profile, 'node_modules', plan.details.packageName), 'generated Plugin receipt escaped Profile package directory')
  await withGeneratedPluginProfileLock(profile, async () => {
    const directory = await existingPluginDirectory(installedPath)
    const manifest = await readIntakeFile(path, directory === undefined, 200000)
    const pkg = manifest === undefined ? undefined : JSON.parse(manifest.toString())
    if (manifest !== undefined) assert(Array.isArray(pkg?.dsh?.profile?.bundles), 'invalid native Profile')
    const registered = pkg?.dsh.profile.bundles.includes(plan.details.packageName) === true
    if (directory === undefined) {
      assert(!registered, 'generated Plugin directory is absent but its Bundle is still registered')
      return
    }
    assert(directory.isDirectory() && !directory.isSymbolicLink(), 'invalid generated Plugin directory')
    const owner = JSON.parse((await readIntakeFile(join(installedPath, '.dsh-med-owner.json'), false))!.toString())
    assert(owner.installationId === installationId && owner.source === plan.resolvedSource && owner.digest === plan.details.sha256, 'generated Plugin ownership mismatch')
    if (registered) {
      pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((name: string) => name !== plan.details.packageName)
      await atomicWrite(path, JSON.stringify(pkg, null, 2) + '\n')
    }
    await rm(installedPath, {recursive: true})
  })
}
