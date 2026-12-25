// LOCKED: false
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, parse as parsePath, resolve } from 'node:path'
import type { CatalogUnitEntry, EntryInstallRequest, EntryTrust } from '../../catalog/entry-index.js'
import type { ComponentType } from '../../catalog/marketplace-types.js'
import type {
  InstallReceiptLayer,
  UserInstallOverrideSpec,
  UserInstallQaObservation,
  UserInstallStageStatus,
} from '../../catalog/user-install-overrides.js'
import { readIntakeFile } from '../../shared/fs-lock.js'
import { isFhirDslEntry } from '../adapters/fhir-dsl-runtime.js'
import { isOmicverseRegistryEntry } from '../runtime/omicverse-mcp-source.js'
import { sourcePythonStartup, sourceSmokePrefix } from '../runtime/python-resolution.js'
import { installComponent, planInstall } from './orchestrate.js'
import { ConfigureRequiredError } from './source-fallback.js'
import type { InstallOptions, InstallOutcome, InstallPlan, RemoteMcpHeaderBinding } from './types.js'

type EntryInstallRequestShape = EntryInstallRequest

const STAGE_SET = new Set<UserInstallStageStatus>([
  'passed',
  'failed',
  'timeout',
  'configure',
  'requires-credentials',
  'unverified',
  'skipped',
  'not-applicable',
  'not-run',
])

const TRANSIENT_ERROR_PATTERNS: RegExp[] = [
  /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EPIPE|EPROTO)\b/i,
  /\bsocket hang up\b/i,
  /\bfetch failed\b/i,
  /\btimed?\s*out\b/i,
  /\bdeadline exceeded\b/i,
  /\binstallation budget\b/i,
  /\brate limit(?:ed)?\b/i,
  /\btoo many requests\b/i,
  /\b(?:HTTP|status)\s*(?:429|500|502|503|504)\b/i,
  /\b(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)\b/i,
  /\btemporarily unavailable\b/i,
  /\bTLS handshake\b/i,
  /\b(?:SIGTERM|SIGINT)\b/i,
  /\baborted\b/i,
]

const DETERMINISTIC_OVERRIDE_PATTERNS: RegExp[] = [
  /\bupstream-repository-unavailable\b/i,
  /\bplatform-unsupported\b/i,
  /\bHTTP\s*404\b/i,
  /\b404 Not Found\b/i,
  /\bno matching distribution\b/i,
  /\bintegrity\b.*\bmismatch\b/i,
]

/** 数据：异常或诊断文本与当前进程环境；算法：剥离环境变量密钥、sk-* 令牌与控制字符，绝不落盘明文凭据。 */
export function redactInstallDiagnostic(error: unknown, env: NodeJS.ProcessEnv = process.env): string {
  let value = error instanceof Error ? error.message : String(error)
  for (const [name, secret] of Object.entries(env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD/i.test(name) && secret && secret.length >= 8) {
      value = value.split(secret).join('[redacted]')
    }
  }
  value = value
    // Short IDs like "task-score" and "risk-level" have to survive feedback.
    // Keep masking long token-shaped strings even without a word boundary.
    .replace(/(?<![a-z0-9])sk-[a-z0-9_-]+|sk-[a-z0-9_-]{20,}|(?:gh[pousr]_|github_pat_)[a-z0-9_-]+|bearer\s+\S+/gi, '[redacted]')
  // A deep import stack can consume the entire feedback budget before the
  // terminal exception. Do not copy local paths, source or free-form output
  // from the tail, or mistake an earlier handled failure for the final one.
  const prefix=sourceSmokePrefix
  const startup=sourcePythonStartup(value)
  if(startup)return startup.report
  if (value.length>4000 && value.startsWith(prefix)) {
    const last=value.lastIndexOf('Traceback (most recent call last):')
    if (last>=0) {
      const trace=value.slice(last)
      const failure=/^(?:[\w.]{1,120}\.)?(ModuleNotFoundError|ImportError|OSError|RuntimeError|AttributeError|TypeError|ValueError|FileNotFoundError|PermissionError|SyntaxError|KeyError|NameError):/m.exec(trace)
      if (failure) {
        const cause=trace.slice(failure.index)
        const module=/^ModuleNotFoundError: No module named '([A-Za-z_][\w.]{0,119})'\s*$/.exec(cause)?.[1]
        const library=/(?:^|[\s:])(lib(?!sk-)[A-Za-z0-9_+.-]{1,80}\.so(?:\.\d{1,4}){0,4}): cannot open shared object file: No such file or directory\b/i.exec(cause)?.[1]
        value=prefix+failure[1]+(module?' (module '+module+')':'')+
          (library?' (loader could not find '+library+'. Check the platform and wheel variants)':'')
      }
    }
  }
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 4000)
}

/** 数据：安装来源定位符与当前进程环境；算法：校验定位符未嵌入进程凭据明文，违反时立即失败关闭。 */
export function assertSecretFreeInstallSource(source: string, env: NodeJS.ProcessEnv = process.env): void {
  for (const [name, secret] of Object.entries(env)) {
    if (/(?:KEY|TOKEN|SECRET|PASSWORD)$/.test(name) && secret && secret.length >= 8) {
      assert(!source.includes(secret), 'installation source must reference credentials rather than contain their values')
    }
  }
}

/** 数据：独立检查模块路径与当前进程环境；算法：拒绝符号链接读取非空 ESM 检查代码（<=2 MiB）并拦截内嵌明文凭据。 */
export async function readEntryChecks(path: string, env: NodeJS.ProcessEnv = process.env): Promise<Buffer> {
  const checks = (await readIntakeFile(resolve(path), false, 2 * 1024 * 1024))!
  assert(checks.toString('utf8').trim(), 'provide a nonempty independent check module')
  for (const [name, secret] of Object.entries(env)) {
    if (/(?:KEY|TOKEN|SECRET|PASSWORD)$/.test(name) && secret && secret.length >= 8) {
      assert(!checks.includes(secret), 'independent check must not embed credentials')
    }
  }
  return checks
}

/** 数据：安装错误文本；算法：区分瞬时网络/限流/超时抖动与确定性配方损坏，避免网络抖动误降级 Formal 组件。 */
export function isTransientInstallFailure(message: string | undefined): boolean {
  if (!message) return false
  if (DETERMINISTIC_OVERRIDE_PATTERNS.some(pattern => pattern.test(message))) return false
  return TRANSIENT_ERROR_PATTERNS.some(pattern => pattern.test(message))
}

/** 数据：目录 Entry 与环境变量表；算法：提取 Entry 声明但当前未配置的必需环境变量名列表。 */
export function findMissingRequiredEnvRefs(
  entry: CatalogUnitEntry | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return (entry?.install?.requiredEnvRefs ?? []).filter(name => !env[name]?.trim())
}

/** 数据：安装定位符；算法：判断是否为本地包/源码仓库安装（而非远端托管 HTTP MCP 端点）。 */
export function isLocalPackageInstallSource(specifier: string | undefined): boolean {
  return typeof specifier === 'string' && /^(?:github|npm|pypi):/i.test(specifier.trim())
}

/**
 * 数据：安装上下文与缺失环境变量；算法：仅缺用户运行时 API Key 的本地 MCP/CLI 先完成隔离安装与激活，
 * 将启动探测标记为 requires-credentials，避免阻塞离线安装或误降级。
 */
export function shouldDeferCredentialGatedStartup(options: {
  dryRun: boolean
  installOnly: boolean
  entry?: CatalogUnitEntry | undefined
  pluginSpecSpecifier?: string | undefined
  resolvedSource?: string | undefined
  missingEnvRefs: readonly string[]
}): boolean {
  if (options.dryRun || options.installOnly) return false
  if (options.missingEnvRefs.length === 0) return false
  if (options.entry !== undefined && !['mcp', 'cli'].includes(options.entry.type)) return false
  const effectiveSpec = options.pluginSpecSpecifier ?? options.resolvedSource
  return isLocalPackageInstallSource(effectiveSpec)
}

/** 数据：目录 Entry；算法：统一提取 MCP 目录级预期协议工具名（含 OmicVerse / FHIR-DSL 源特例）。 */
export function resolveCatalogMcpToolName(entry: CatalogUnitEntry | undefined): string | undefined {
  return entry?.type === 'mcp'
    && entry.sourceName !== undefined
    && (/^[A-Za-z0-9_-]{1,80}$/.test(entry.sourceName) || isOmicverseRegistryEntry(entry) || isFhirDslEntry(entry))
    ? entry.sourceName
    : undefined
}

export function toInstallStageStatus(
  value: string | undefined,
  fallback: UserInstallStageStatus,
): UserInstallStageStatus {
  return value !== undefined && STAGE_SET.has(value as UserInstallStageStatus)
    ? (value as UserInstallStageStatus)
    : fallback
}

/** 数据：安装结果、层级与可选磁盘回执摘要；算法：投影标准化脱敏 QA 观测记录（优先绑定真实落盘回执 SHA-256）。 */
export function buildInstallQaObservation(options: {
  entryId: string
  outcome: InstallOutcome
  layer: InstallReceiptLayer
  verificationMode: 'installation' | 'startup'
  credentialGatedStartupDeferred: boolean
  missingEnvRefs: readonly string[]
  round?: number
  diskReceiptSha256?: string
}): UserInstallQaObservation {
  const {
    entryId,
    outcome,
    layer,
    verificationMode,
    credentialGatedStartupDeferred,
    missingEnvRefs,
    round,
    diskReceiptSha256,
  } = options
  const status: UserInstallQaObservation['status'] = outcome.status === 'installed'
    ? 'installed'
    : outcome.status === 'configure'
      ? 'configure'
      : 'failed'
  // Explicit --install-only does not prove that credentials were the sole
  // reason for deferral. Only the installer's source-aware decision does.
  const startupDeferred = credentialGatedStartupDeferred && missingEnvRefs.length > 0 && status === 'installed'
  const fallbackDigest = createHash('sha256').update(JSON.stringify({
    entryId,
    layer,
    ...(round === undefined ? {} : { round }),
    status: outcome.status,
    installationId: outcome.installationId ?? null,
    resolvedSource: outcome.plan.resolvedSource,
    stages: outcome.stages ?? null,
    tools: outcome.tools ?? null,
  })).digest('hex')
  return {
    layer,
    status,
    observedAt: new Date().toISOString(),
    verificationMode,
    installation: toInstallStageStatus(outcome.stages?.installation.status, status === 'installed' ? 'passed' : 'failed'),
    activation: toInstallStageStatus(outcome.stages?.activation.status, status === 'installed' ? 'passed' : 'unverified'),
    startup: startupDeferred
      ? 'requires-credentials'
      : toInstallStageStatus(outcome.stages?.startup.status, status === 'installed' ? 'not-run' : 'failed'),
    ...(outcome.installationId ? { installationId: outcome.installationId } : {}),
    ...(outcome.installedPath ? { installedPath: outcome.installedPath } : {}),
    receiptSha256: diskReceiptSha256 ?? fallbackDigest,
    ...(outcome.tools?.length ? { tools: outcome.tools } : {}),
    ...(outcome.error ? { error: redactInstallDiagnostic(outcome.error) } : {}),
  }
}

/** 数据：命令行或覆写记录中的远端请求头环境变量映射；算法：校验语法与唯一性，构造无明文密钥的绑定数组。 */
export function parseRemoteHeaderBindings(
  headerEnvs: readonly string[],
  headerPrefixes: readonly string[],
): RemoteMcpHeaderBinding[] | undefined {
  if (headerEnvs.length === 0 && headerPrefixes.length === 0) return undefined
  const prefixes = new Map<string, string>()
  for (const item of headerPrefixes) {
    const separator = item.indexOf('=')
    if (separator <= 0) throw new Error('--header-prefix requires Header=prefix')
    const name = item.slice(0, separator).trim()
    const prefix = item.slice(separator + 1)
    if (!name || prefixes.has(name.toLowerCase())) throw new Error(`duplicate or invalid --header-prefix: ${item}`)
    prefixes.set(name.toLowerCase(), prefix)
  }
  const seen = new Set<string>()
  const bindings: RemoteMcpHeaderBinding[] = []
  for (const item of headerEnvs) {
    const separator = item.indexOf('=')
    if (separator <= 0 || separator === item.length - 1) throw new Error('--header-env requires Header=ENV_VAR')
    const name = item.slice(0, separator).trim()
    const envVar = item.slice(separator + 1).trim()
    if (!name || !envVar || seen.has(name.toLowerCase())) throw new Error(`duplicate or invalid --header-env: ${item}`)
    seen.add(name.toLowerCase())
    const prefix = prefixes.get(name.toLowerCase())
    bindings.push({ name, valueFromEnv: envVar, ...(prefix === undefined ? {} : { prefix }) })
  }
  for (const name of prefixes.keys()) {
    if (!seen.has(name)) throw new Error(`--header-prefix requires matching --header-env for ${name}`)
  }
  return bindings
}

export interface BuildEntryInstallOptionsInput {
  resolvedSource: string
  layer?: 'system' | 'user'
  entry?: CatalogUnitEntry | undefined
  officialEntry?: CatalogUnitEntry | undefined
  entryRequest?: EntryInstallRequestShape | undefined
  savedSpec?: UserInstallOverrideSpec | undefined
  cliFlags?: {
    type?: ComponentType | undefined
    profile?: string | undefined
    skill?: string | undefined
    bin?: string | undefined
    asset?: string | undefined
    entrypoint?: string | undefined
    version?: string | undefined
    sha256?: string | undefined
    stripComponents?: number | undefined
    serverName?: string | undefined
    headerEnvs?: readonly string[] | undefined
    headerPrefixes?: readonly string[] | undefined
    installOnly?: boolean | undefined
    dryRun?: boolean | undefined
    noUserPath?: boolean | undefined
    allowUnreviewed?: boolean | undefined
  } | undefined
  generatedOptions?: Partial<Pick<InstallOptions, 'type' | 'generatedPythonArtifact' | 'pythonGrant' | 'pythonWheelLock' | 'generatedSkillArtifact' | 'generatedPluginArtifact' | 'generatedMcpArtifact'>> | undefined
  generatedEntry?: boolean | undefined
  userOverrideTrust?: EntryTrust | undefined
  entryTrustOverride?: EntryTrust | undefined
  allowCatalogOverride?: boolean | undefined
  deferCredentialGatedStartup?: boolean | undefined
  sandboxDshHome?: string | undefined
  explicitDshHome?: string | undefined
  configureUserPath?: boolean | undefined
  mcpValidationProfile?: string | undefined
  emitProgressStderr?: boolean | undefined
}

export interface BuiltEntryInstallCall {
  targetSource: string
  targetType: ComponentType | undefined
  verificationMode: 'installation' | 'startup'
  catalogMcpTool: string | undefined
  headerBindings: RemoteMcpHeaderBinding[] | undefined
  installOptions: InstallOptions
}

/**
 * 数据：目录 Entry、系统/用户安装层级、本地覆写参数与生成制品；
 * 算法：按确定性优先级合并安装选项，供 install、repair 与 create/check-entry 共用。
 */
export function buildEntryInstallOptions(input: BuildEntryInstallOptionsInput): BuiltEntryInstallCall {
  const layer = input.layer ?? 'system'
  const useSaved = layer === 'user' && input.savedSpec !== undefined
  const flags = input.cliFlags
  const mergedHeaderEnvs = flags?.headerEnvs?.length ? flags.headerEnvs : (useSaved ? (input.savedSpec?.headerEnvs ?? []) : [])
  const mergedHeaderPrefixes = flags?.headerPrefixes?.length ? flags.headerPrefixes : (useSaved ? (input.savedSpec?.headerPrefixes ?? []) : [])
  const headerBindings = parseRemoteHeaderBindings(mergedHeaderEnvs, mergedHeaderPrefixes)
  const targetSource = useSaved && input.savedSpec?.source !== undefined ? input.savedSpec.source : input.resolvedSource
  const targetType = flags?.type
    ?? (useSaved ? input.savedSpec?.type : undefined)
    ?? input.generatedOptions?.type
    ?? input.entryRequest?.type
    ?? (useSaved ? (input.entry?.type ?? input.officialEntry?.type) : undefined)
  const targetProfile = flags?.profile ?? (useSaved ? input.savedSpec?.profile : undefined) ?? input.entryRequest?.profile
  const targetSkill = flags?.skill ?? (useSaved ? input.savedSpec?.skill : undefined)
  const targetBin = flags?.bin ?? (useSaved ? input.savedSpec?.bin : undefined)
  const targetAsset = flags?.asset ?? (useSaved ? input.savedSpec?.asset : undefined)
  const targetEntrypoint = flags?.entrypoint ?? (useSaved ? input.savedSpec?.entrypoint : undefined)
  const targetVersion = flags?.version ?? (useSaved ? input.savedSpec?.version : undefined)
  const targetSha256 = flags?.sha256 ?? (useSaved ? input.savedSpec?.sha256 : undefined)
  const targetStrip = flags?.stripComponents ?? (useSaved ? input.savedSpec?.stripComponents : undefined)
  const targetServerName = flags?.serverName ?? (useSaved ? input.savedSpec?.serverName : undefined) ?? input.entryRequest?.serverName
  const targetInstallOnly = Boolean(flags?.installOnly)
    || Boolean(input.deferCredentialGatedStartup)
    || (useSaved && input.savedSpec?.installOnly === true)
  const verificationMode: 'installation' | 'startup' = targetInstallOnly ? 'installation' : 'startup'
  const catalogMcpTool = resolveCatalogMcpToolName(input.entry ?? input.officialEntry)
  const targetEntryTrust = input.entryTrustOverride ?? (layer === 'system' ? input.officialEntry?.trust : input.entry?.trust)
  const noUserPath = Boolean(flags?.noUserPath)
  const configureUserPath = input.configureUserPath ?? (!noUserPath && input.sandboxDshHome === undefined)
  const resolvedDshHome = input.explicitDshHome
    ?? input.sandboxDshHome
    ?? (noUserPath ? resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh')) : undefined)

  const installOptions: InstallOptions = {
    ...(input.generatedOptions ?? {}),
    ...(targetType === undefined ? {} : { type: targetType }),
    ...(targetProfile === undefined ? {} : { profile: targetProfile }),
    ...(input.mcpValidationProfile === undefined ? {} : { mcpValidationProfile: input.mcpValidationProfile }),
    ...(targetSkill === undefined ? {} : { skill: targetSkill }),
    ...(targetBin === undefined ? {} : { bin: targetBin }),
    ...(targetAsset === undefined ? {} : { asset: targetAsset }),
    ...(targetEntrypoint === undefined ? {} : { entrypoint: targetEntrypoint }),
    ...(targetVersion === undefined ? {} : { version: targetVersion }),
    ...(targetSha256 === undefined ? {} : { sha256: targetSha256 }),
    ...(targetStrip === undefined ? {} : { stripComponents: targetStrip }),
    ...(targetServerName === undefined ? {} : { serverName: targetServerName }),
    ...(input.entryRequest?.mcpToolSelection === undefined ? {} : { mcpToolSelection: input.entryRequest.mcpToolSelection }),
    ...(input.entryRequest?.mcpExpectedTool === undefined ? {} : { mcpExpectedTool: input.entryRequest.mcpExpectedTool }),
    ...(catalogMcpTool === undefined ? {} : { catalogMcpTool }),
    ...(headerBindings === undefined ? {} : { headerBindings }),
    dryRun: Boolean(flags?.dryRun),
    ...(process.env.SAGEMED_INSTALL_BUDGET_MS === undefined ? {} : { budgetMs: Number(process.env.SAGEMED_INSTALL_BUDGET_MS) }),
    ...(input.emitProgressStderr && process.env.SAGEMED_INSTALL_PROGRESS === '1'
      ? {
          progress: ({ phase }: { phase: string }) => {
            process.stderr.write(`${JSON.stringify({ installProgress: phase })}\n`)
          },
        }
      : {}),
    verificationMode,
    allowUnreviewed: Boolean(flags?.allowUnreviewed)
      || (Boolean(input.generatedEntry) && input.entry?.trust === 'formal')
      || (layer === 'user' && input.userOverrideTrust === 'formal'),
    ...(input.allowCatalogOverride ? { allowCatalogOverride: true } : {}),
    ...(targetEntryTrust === undefined ? {} : { entryTrust: targetEntryTrust }),
    configureUserPath,
    ...(resolvedDshHome === undefined ? {} : { dshHome: resolvedDshHome }),
  }

  return {
    targetSource,
    targetType,
    verificationMode,
    catalogMcpTool,
    headerBindings,
    installOptions,
  }
}

export interface VerifiedDiskReceipt {
  receiptPath: string
  bytes: Buffer
  sha256: string
  schemaVersion: 2
}

/** 数据：DSH_HOME 与安装编号；算法：拒绝符号链接读取 schema v2 磁盘回执，核对归属并计算真实字节 SHA-256。 */
export async function readVerifiedDiskReceipt(options: {
  dshHomePath: string
  installationId: string | undefined
  installedPath?: string | undefined
  expectedRequestedSource?: string | undefined
  strict?: boolean | undefined
}): Promise<VerifiedDiskReceipt | undefined> {
  const strict = Boolean(options.strict)
  if (!options.installationId) {
    assert(!strict, 'installer did not produce an installationId for receipt verification')
    return undefined
  }
  const receiptPath = join(resolve(options.dshHomePath), 'dsh-med', 'receipts', `${options.installationId}.json`)
  const bytes = await readIntakeFile(receiptPath, !strict, 4 * 1024 * 1024).catch(error => {
    if (strict) throw error
    return undefined
  })
  if (!bytes) return undefined
  const receipt = JSON.parse(bytes.toString('utf8')) as {
    schemaVersion?: unknown
    installationId?: unknown
    installedPath?: unknown
    plan?: { requestedSource?: unknown }
  }
  if (strict) {
    assert(
      receipt.schemaVersion === 2
        && receipt.installationId === options.installationId
        && receipt.installedPath === options.installedPath
        && receipt.plan?.requestedSource === options.expectedRequestedSource,
      'actual installation receipt mismatch',
    )
  } else if (receipt.schemaVersion !== 2 || receipt.installationId !== options.installationId) {
    return undefined
  }
  return {
    receiptPath,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    schemaVersion: 2,
  }
}

export interface ContractCheckContext {
  outcome: InstallOutcome
  installedPath: string
  dshHomePath: string
  diskReceipt: VerifiedDiskReceipt | undefined
}

export interface ContractCheckResult<TValue = unknown> {
  passed: boolean
  detail?: string | undefined
  value?: TValue | undefined
  error?: unknown
}

export interface StagedInstallAndVerifyOptions<TContract = undefined> {
  entryId: string
  targetSource: string
  installOptions: InstallOptions
  layer?: InstallReceiptLayer | undefined
  verificationMode?: 'installation' | 'startup' | undefined
  credentialGatedStartupDeferred?: boolean | undefined
  missingEnvRefs?: readonly string[] | undefined
  round?: number | undefined
  /** Stage 1: verify plan.revision matches the Entry's pinned immutable source revision before installing. */
  expectedPlanRevision?: string | undefined
  /** Stage 2: enforce strict admission invariants (status=installed, immutable plan consistency, schema-v2 disk receipt). */
  strictReceipt?: boolean | undefined
  /** Stage 2: require installed MCP server to expose every declared tool name. */
  expectedMcpTools?: readonly string[] | undefined
  /** Invoked as soon as Stage 2 installComponent returns an outcome so callers can persist partial diagnostics. */
  onOutcome?: ((outcome: InstallOutcome) => void | Promise<void>) | undefined
  /** Invoked as soon as Stage 2 verifies the on-disk receipt, prior to Stage 3 contract checks. */
  onDiskReceipt?: ((receipt: VerifiedDiskReceipt) => void | Promise<void>) | undefined
  /** Stage 3: optional independent host behavior & integration contract check (never claims business/clinical validity). */
  contractCheck?: ((ctx: ContractCheckContext) => Promise<ContractCheckResult<TContract>>) | undefined
  services?: {
    plan: typeof planInstall
    install: typeof installComponent
  } | undefined
}

export interface StagedInstallAndVerifyResult<TContract = undefined> {
  outcome: InstallOutcome
  plan?: InstallPlan
  diskReceipt?: VerifiedDiskReceipt
  qa: UserInstallQaObservation
  transientFailure: boolean
  contract?: TContract
  stageSummary: {
    stage1_install: UserInstallStageStatus
    stage2_probe: UserInstallStageStatus
    stage3_contract: 'not-run' | 'passed' | 'failed'
  }
}

/**
 * 数据：统一安装请求、不可变版本约束与可选独立契约钩子；
 * 算法：按 Stage 1（制品钉死与隔离落盘）→ Stage 2（激活、启动探测与磁盘回执核验）→ Stage 3（独立宿主契约与集成回合）
 * 顺序执行，输出标准化 QA 回执与阶段状态（保持 outcome.stages.business 为 unverified，不越界宣称业务/临床有效性）。
 */
export async function runStagedInstallAndVerify<TContract = undefined>(
  options: StagedInstallAndVerifyOptions<TContract>,
): Promise<StagedInstallAndVerifyResult<TContract>> {
  // Stage 1: Secret-free source check & optional immutable revision precheck
  assertSecretFreeInstallSource(options.targetSource)
  const services = options.services ?? { plan: planInstall, install: installComponent }
  const verificationMode = options.verificationMode ?? options.installOptions.verificationMode ?? 'startup'
  const layer = options.layer ?? 'user'
  let plan: InstallPlan | undefined
  if (options.expectedPlanRevision !== undefined) {
    plan = await services.plan(options.targetSource, options.installOptions)
    assert(
      plan.revision === options.expectedPlanRevision,
      'installation plan does not match the declared immutable source revision',
    )
  }

  // Stage 2: Materialize, activate/probe, assert declared MCP tools & attest schema-v2 disk receipt
  const dshHomePath = resolve(options.installOptions.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'))
  let outcome = await services.install(options.targetSource, options.installOptions)
  await options.onOutcome?.(outcome)

  if (options.strictReceipt) {
    if (outcome.status === 'configure') {
      const configureErr = new ConfigureRequiredError(outcome.missingRequiredEnvRefs ?? [])
      if (outcome.error) configureErr.message = outcome.error
      throw configureErr
    }
    assert(
      outcome.status === 'installed' && outcome.installationId && outcome.installedPath && outcome.stages,
      'installer did not produce an actual installation receipt',
    )
    if (plan !== undefined) {
      assert(
        outcome.plan.resolvedSource === plan.resolvedSource && outcome.plan.revision === plan.revision,
        'source changed between install planning and completion',
      )
    }
    assert(
      outcome.plan.requestedSource === options.targetSource
        && (outcome.stages.installation.status === 'passed' || outcome.stages.startup.status === 'passed'),
      'no successful installation/startup observation',
    )
  }

  if (options.expectedMcpTools && options.expectedMcpTools.length > 0 && outcome.status === 'installed') {
    const installedTools = outcome.tools ?? outcome.plan.details.tools ?? []
    assert(
      options.expectedMcpTools.every(tool => installedTools.includes(tool)),
      'installed MCP did not expose the declared Entry tool',
    )
  }

  let diskReceipt: VerifiedDiskReceipt | undefined
  if (!options.installOptions.dryRun && (options.strictReceipt || outcome.installationId !== undefined)) {
    diskReceipt = await readVerifiedDiskReceipt({
      dshHomePath,
      installationId: outcome.installationId,
      installedPath: outcome.installedPath,
      expectedRequestedSource: options.targetSource,
      strict: options.strictReceipt,
    })
    if (diskReceipt !== undefined) {
      await options.onDiskReceipt?.(diskReceipt)
    }
  }

  // Stage 3: Optional independent host behavior & integration turn contract check
  let contractResult: ContractCheckResult<TContract> | undefined
  let stage3Status: 'not-run' | 'passed' | 'failed' = 'not-run'
  let contractFailureDetail: string | undefined
  if (options.contractCheck && !options.installOptions.dryRun && outcome.status === 'installed' && outcome.installedPath) {
    contractResult = await options.contractCheck({
      outcome,
      installedPath: outcome.installedPath,
      dshHomePath,
      diskReceipt,
    })
    stage3Status = contractResult.passed ? 'passed' : 'failed'
    if (!contractResult.passed) {
      if (contractResult.error !== undefined) {
        throw contractResult.error instanceof Error ? contractResult.error : new Error(String(contractResult.error))
      }
      contractFailureDetail = redactInstallDiagnostic(contractResult.detail ?? 'independent contract verification failed')
    }
  }

  const builtQa = buildInstallQaObservation({
    entryId: options.entryId,
    outcome,
    layer,
    verificationMode,
    credentialGatedStartupDeferred: Boolean(options.credentialGatedStartupDeferred),
    missingEnvRefs: options.missingEnvRefs ?? [],
    ...(options.round === undefined ? {} : { round: options.round }),
    ...(diskReceipt === undefined ? {} : { diskReceiptSha256: diskReceipt.sha256 }),
  })
  const qa: UserInstallQaObservation = contractFailureDetail === undefined
    ? builtQa
    : { ...builtQa, status: 'failed', error: contractFailureDetail }
  const transientFailure = qa.status === 'failed'
    && isTransientInstallFailure(qa.error)

  return {
    outcome,
    ...(plan === undefined ? {} : { plan }),
    ...(diskReceipt === undefined ? {} : { diskReceipt }),
    qa,
    transientFailure,
    ...(contractResult?.value === undefined ? {} : { contract: contractResult.value }),
    stageSummary: {
      stage1_install: qa.installation,
      stage2_probe: qa.startup,
      stage3_contract: stage3Status,
    },
  }
}

/** 数据：可选沙箱根目录与执行闭包；算法：在独立 DSH_HOME 与隔离缓存中执行安装/修复，退出时彻底清理零残留。 */
export async function withInstallSandbox<T>(
  sandboxDir: string | undefined,
  dryRun: boolean,
  fn: (sandboxDshHome: string | undefined) => Promise<T>,
): Promise<{ value: T; sandboxCleaned: boolean }> {
  if (sandboxDir === undefined || dryRun) {
    return { value: await fn(undefined), sandboxCleaned: false }
  }
  const sandboxRoot = resolve(sandboxDir)
  if (parsePath(sandboxRoot).root === sandboxRoot || sandboxRoot === resolve(process.cwd())) {
    throw new Error('--sandbox must point to a dedicated directory, not a filesystem root or current checkout')
  }
  const sandboxDshHome = join(sandboxRoot, 'dsh-home')
  const sandboxTmp = join(sandboxRoot, 'tmp')
  const sandboxCache = join(sandboxRoot, 'cache')
  await rm(sandboxRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  await mkdir(sandboxDshHome, { recursive: true })
  await mkdir(sandboxTmp, { recursive: true })
  await mkdir(sandboxCache, { recursive: true })
  const savedEnv = new Map<string, string | undefined>()
  const overrides: Record<string, string> = {
    TMP: sandboxTmp,
    TEMP: sandboxTmp,
    PIP_CACHE_DIR: join(sandboxCache, 'pip'),
    UV_CACHE_DIR: join(sandboxCache, 'uv'),
    npm_config_cache: join(sandboxCache, 'npm'),
  }
  for (const [key, value] of Object.entries(overrides)) {
    savedEnv.set(key, process.env[key])
    process.env[key] = value
  }
  try {
    const value = await fn(sandboxDshHome)
    return { value, sandboxCleaned: true }
  } finally {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(sandboxRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }).catch(() => undefined)
  }
}
