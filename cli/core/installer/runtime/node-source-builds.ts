import { createHash } from 'node:crypto'
// LOCKED: false
import { lstat, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { providerTreeIntegrity } from '../engine/shared.js'
import { npmArgv, remainingProcessTimeout, type run } from '../../shared/process.js'
import { verifyReviewedNodeSourceEntrypoint, type ReviewedNodeSourceEntrypoint } from './node-source-entrypoints.js'
import { TAIWAN_HEALTH_MCP, TAIWAN_HEALTH_STDIO } from './taiwan-health-mcp.js'

const BUILD_RECEIPT = 'dsh-med-node-build.json'
const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
export interface ReviewedNodeBuildEvidence {
  schemaVersion: 1
  policyId: string
  packageName: string
  version: string
  entrypoint: string
  outputSha256: string
  compilerVersion: string
  compilerSha256: string
  sourceEvidence: Readonly<Record<string, string>>
  generatedOutputs?: Record<string, string>
  generatedTreeIntegrity?: string
  runtimeAdaptation?: { recipe: string; originalSha256: string; adaptedSha256: string }
}

const HEALTHCLAW_BUILD = 'healthclaw-locked-stdio-v2'
const HEALTHCLAW_TOOLS_INPUT = '148c402083a3bf1364b105d1c49f1c60019b1b05b308b3025725899b0c333a0d'
const HEALTHCLAW_TOOLS_OUTPUT = '79fa0a4275f99155dc17ca7dd7772f7941bd06537081c67b4b9447c1a4d1ce79'
const HEALTHCLAW_ORIGINAL = 'dsh-med-healthclaw-original-tools.js'

function healthclawSeedBuild(policy: ReviewedNodeSourceEntrypoint): boolean {
  return policy.build?.id === HEALTHCLAW_BUILD && policy.packageName === 'fhir-mcp-guardrails' && policy.version === '1.10.0'
    && policy.sourceEvidence['services/agent-orchestrator/src/tools.ts'] === HEALTHCLAW_TOOLS_INPUT
}

function taiwanHealthBuild(policy: ReviewedNodeSourceEntrypoint): boolean {
  const pin = TAIWAN_HEALTH_MCP
  return policy.build?.id === pin.buildPolicy && policy.packageName === pin.packageName && policy.version === pin.version
    && policy.entrypoint === pin.entrypoint && policy.sourceEvidence[pin.manifest] === pin.sourceEvidence[pin.manifest]
}

/** 数据：固定源码及锁定编译器输出；算法：纠正seed摘要与写入错误传播，其他字节保持，未知构建拒绝套用。 */
export function reviewedHealthClawToolsOutput(policy: ReviewedNodeSourceEntrypoint, original: string): string | undefined {
  if (!healthclawSeedBuild(policy)) return undefined
  if (digest(Buffer.from(original.replace(/\r\n/g, '\n'))) !== HEALTHCLAW_TOOLS_OUTPUT
    || original.split('data.created?.length ?? 0').length !== 2) throw new Error('HealthClaw compiled tools differ from the reviewed locked build')
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const validation = '        const validation = await this.validateResource(resource, headers);'
  const start = original.indexOf('    async commitWrite('), end = original.indexOf('    // --- Tool implementations with reasoning ---', start)
  if (original.split(validation).length !== 2 || start < 0 || end < start) throw new Error('HealthClaw compiled write methods differ')
  const commit = original.slice(start, end), returned = '        return (await resp.json());'
  if (commit.split(returned).length !== 2) throw new Error('HealthClaw compiled write response differs')
  const repairedCommit = commit.replace(returned, '        if (!resp.ok) return (0, backend_failure_1.backendFailureResult)(resp);' + eol + returned)
  return (original.slice(0, start) + repairedCommit + original.slice(end))
    .replace(validation, validation + eol + '        if (Object.prototype.hasOwnProperty.call(validation, "error")) return validation;')
    .replace('data.created?.length ?? 0', 'data.created_count ?? 0')
    .replace('Returns created resource IDs and a ready-to-use step_up_token.', 'Returns created_count, tenant_id and a ready-to-use step_up_token. Resource IDs can be queried with read tools.')
}

/** 数据：锁定编译后的实际dist目录；算法：绑定全部生成文件及路径，避免只查stdio而漏掉被导入模块的变化。 */
async function generatedOutputs(root: string, work: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  const visit = async (path: string): Promise<void> => {
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('reviewed npm generated output directory is unsafe')
    const names = (await readdir(path)).sort()
    for (const name of names) {
      const file = resolve(path, name), stat = await lstat(file)
      if (stat.isDirectory() && !stat.isSymbolicLink()) await visit(file)
      else result[relative(work, file).split(sep).join('/')] = digest(await ordinaryFile(root, file))
    }
  }
  await visit(resolve(work, 'dist'))
  return result
}

/** Every reviewed input, installed compiler and generated output must remain
 * an ordinary file under the same owned source root, including all parents. */
async function ordinaryFile(root: string, path: string): Promise<Buffer> {
  const base = resolve(root)
  if (!isAbsolute(path) || path !== resolve(path) || !path.startsWith(base + sep)) throw new Error('reviewed npm build file escapes its source root')
  const components = relative(base, path).split(sep)
  if (components.some(part => part === '' || part === '.' || part === '..')) throw new Error('reviewed npm build file escapes its source root')
  let current = base
  const rootInfo = await lstat(base).catch(() => undefined)
  if (rootInfo?.isDirectory() !== true || rootInfo.isSymbolicLink()) throw new Error('reviewed npm build root is missing or unsafe')
  for (const [index, part] of components.entries()) {
    current = resolve(current, part)
    const info = await lstat(current).catch(() => undefined)
    if (info === undefined || info.isSymbolicLink() || (index === components.length - 1 ? !info.isFile() : !info.isDirectory())) {
      throw new Error(`reviewed npm build file is missing or unsafe: ${relative(base, current)}`)
    }
  }
  const actualRoot = await realpath(base)
  const actual = await realpath(path)
  if (!actual.startsWith(actualRoot + sep)) throw new Error('reviewed npm build file escapes its real source root')
  return await readFile(path)
}

function buildRoot(work: string, policy: ReviewedNodeSourceEntrypoint): string {
  const build = policy.build
  if (build === undefined || build.kind !== 'locked-typescript') throw new Error('source npm package has no reviewed locked build')
  const parts = build.projectDirectory === '.' ? [] : build.projectDirectory.split('/')
  if (parts.some(part => !/^[a-zA-Z0-9_.-]+$/.test(part) || part === '.' || part === '..')) throw new Error('reviewed npm build project path is unsafe')
  const root = resolve(work, ...parts.map(() => '..'))
  if (resolve(root, build.projectDirectory) !== resolve(work)) throw new Error('reviewed npm build project differs from the selected package directory')
  if (policy.entrypoint.split('/').some(part => !/^[a-zA-Z0-9_.-]+$/.test(part) || part === '.' || part === '..')) throw new Error('reviewed npm build entrypoint is unsafe')
  return root
}

async function verifiedInputs(work: string, policy: ReviewedNodeSourceEntrypoint): Promise<string> {
  const root = buildRoot(work, policy)
  await verifyReviewedNodeSourceEntrypoint(policy, async path => await ordinaryFile(root, resolve(root, path)))
  const manifest = JSON.parse((await ordinaryFile(root, resolve(work, 'package.json'))).toString('utf8')) as { name?: unknown; version?: unknown }
  const lock = JSON.parse((await ordinaryFile(root, resolve(work, policy.build!.lockFile))).toString('utf8')) as { lockfileVersion?: unknown; packages?: Record<string, { name?: unknown; version?: unknown }> }
  const lockRootVersion = taiwanHealthBuild(policy) ? TAIWAN_HEALTH_MCP.lockRootVersion : policy.version
  if (manifest.name !== policy.packageName || manifest.version !== policy.version
    || lock.lockfileVersion !== 3 || lock.packages?.['']?.name !== manifest.name || lock.packages['']?.version !== lockRootVersion
    || lock.packages['node_modules/typescript']?.version !== policy.build!.compilerVersion) {
    throw new Error('reviewed npm build lock identity or compiler differs from its fixed source')
  }
  return root
}

async function compilerEvidence(root: string, work: string, policy: ReviewedNodeSourceEntrypoint): Promise<{ path: string; sha256: string }> {
  const path = resolve(work, 'node_modules/typescript/bin/tsc')
  const manifest = JSON.parse((await ordinaryFile(root, resolve(work, 'node_modules/typescript/package.json'))).toString('utf8')) as { name?: unknown; version?: unknown }
  if (manifest.name !== 'typescript' || manifest.version !== policy.build!.compilerVersion) throw new Error('reviewed locked TypeScript compiler version differs')
  return { path, sha256: digest(await ordinaryFile(root, path)) }
}

/** npm ci retains the upstream lock and includes its declared build dependencies.
 * Lifecycle scripts remain disabled; only the original locked compiler/config
 * are executed. Missing dist/stdio.js never falls back to the HTTP entrypoint. */
export async function buildReviewedNodeSource(work: string, policy: ReviewedNodeSourceEntrypoint, runner: typeof run, env: NodeJS.ProcessEnv): Promise<ReviewedNodeBuildEvidence> {
  const root = await verifiedInputs(work, policy)
  const installed = await runner(npmArgv('ci', '--ignore-scripts', '--include=dev', '--no-audit', '--no-fund'), { cwd: work, env, timeoutMs: remainingProcessTimeout(0) || 600_000 })
  if (installed.exitCode !== 0) throw new Error(`reviewed locked npm installation failed: ${installed.stderr.trim() || installed.stdout.trim()}`)
  // Fail closed if installation touched an original pinned input.
  await verifiedInputs(work, policy)
  const compiler = await compilerEvidence(root, work, policy)
  const result = await runner([process.execPath, compiler.path, '-p', policy.build!.compilerConfig, '--pretty', 'false'], { cwd: work, env, timeoutMs: 300_000 })
  if (result.exitCode !== 0) throw new Error(`reviewed locked TypeScript build failed: ${result.stderr.trim() || result.stdout.trim()}`)
  await verifiedInputs(work, policy)
  let runtimeAdaptation: ReviewedNodeBuildEvidence['runtimeAdaptation']
  if (healthclawSeedBuild(policy)) {
    const original = await ordinaryFile(root, resolve(work, 'dist/tools.js'))
    const adapted = reviewedHealthClawToolsOutput(policy, original.toString('utf8'))!
    await writeFile(resolve(work, HEALTHCLAW_ORIGINAL), original, { flag: 'wx' })
    await writeFile(resolve(work, 'dist/tools.js'), adapted, 'utf8')
    runtimeAdaptation = { recipe: 'healthclaw-seed-and-write-v1', originalSha256: digest(original), adaptedSha256: digest(Buffer.from(adapted)) }
  }
  const taiwanHealth = taiwanHealthBuild(policy)
  if (taiwanHealth) {
    await writeFile(resolve(work, TAIWAN_HEALTH_MCP.entrypoint), TAIWAN_HEALTH_STDIO, { flag: 'wx' })
    await writeFile(resolve(work, TAIWAN_HEALTH_MCP.dotenvFile), '', { flag: 'wx' })
  }
  const outputSha256 = digest(await ordinaryFile(root, resolve(work, policy.entrypoint)))
  const evidence: ReviewedNodeBuildEvidence = { schemaVersion: 1, policyId: policy.build!.id, packageName: policy.packageName, version: policy.version, entrypoint: policy.entrypoint, outputSha256, compilerVersion: policy.build!.compilerVersion, compilerSha256: compiler.sha256, sourceEvidence: policy.sourceEvidence,
    ...(runtimeAdaptation === undefined ? {} : { runtimeAdaptation, generatedOutputs: await generatedOutputs(root, work) }),
    ...(taiwanHealth || policy.build!.projectDirectory === '.' ? { generatedTreeIntegrity: await providerTreeIntegrity(resolve(work, 'dist')) } : {}) }
  await writeFile(resolve(work, BUILD_RECEIPT), JSON.stringify(evidence, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' })
  return evidence
}

/** Reuse and post-copy checks bind generated bytes to the pinned build inputs;
 * they cannot select package.main or a surviving TypeScript/HTTP fallback. */
export async function inspectReviewedNodeBuild(work: string, policy: ReviewedNodeSourceEntrypoint): Promise<{ entrypoint: string; evidence: ReviewedNodeBuildEvidence }> {
  const root = await verifiedInputs(work, policy)
  const evidence = JSON.parse((await ordinaryFile(root, resolve(work, BUILD_RECEIPT))).toString('utf8')) as ReviewedNodeBuildEvidence
  const compiler = await compilerEvidence(root, work, policy)
  const entrypoint = resolve(work, policy.entrypoint)
  const outputSha256 = digest(await ordinaryFile(root, entrypoint))
  if (evidence.schemaVersion !== 1 || evidence.policyId !== policy.build!.id || evidence.packageName !== policy.packageName || evidence.version !== policy.version
    || evidence.entrypoint !== policy.entrypoint || evidence.outputSha256 !== outputSha256 || evidence.compilerVersion !== policy.build!.compilerVersion
    || evidence.compilerSha256 !== compiler.sha256 || JSON.stringify(evidence.sourceEvidence) !== JSON.stringify(policy.sourceEvidence)) {
    throw new Error('reviewed npm generated entrypoint differs from its build evidence')
  }
  if (healthclawSeedBuild(policy)) {
    const original = await ordinaryFile(root, resolve(work, HEALTHCLAW_ORIGINAL))
    const expected = reviewedHealthClawToolsOutput(policy, original.toString('utf8'))!
    const actual = await ordinaryFile(root, resolve(work, 'dist/tools.js'))
    if (actual.toString('utf8') !== expected || evidence.runtimeAdaptation?.recipe !== 'healthclaw-seed-and-write-v1'
      || evidence.runtimeAdaptation.originalSha256 !== digest(original) || evidence.runtimeAdaptation.adaptedSha256 !== digest(actual)
      || JSON.stringify(evidence.generatedOutputs) !== JSON.stringify(await generatedOutputs(root, work))) {
      throw new Error('reviewed npm generated dependencies differ from their build evidence')
    }
  }
  const taiwanHealth = taiwanHealthBuild(policy)
  if ((taiwanHealth || policy.build!.projectDirectory === '.')
    && evidence.generatedTreeIntegrity !== await providerTreeIntegrity(resolve(work, 'dist'))) {
    throw new Error('reviewed npm generated dependencies differ from their build evidence')
  }
  if (taiwanHealth && (outputSha256 !== digest(Buffer.from(TAIWAN_HEALTH_STDIO))
    || (await ordinaryFile(root, resolve(work, TAIWAN_HEALTH_MCP.dotenvFile))).length !== 0)) {
    throw new Error('Taiwan Health MCP generated launcher or dependencies differ from their build evidence')
  }
  return { entrypoint, evidence }
}
