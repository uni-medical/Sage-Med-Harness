// LOCKED: false
/** Shared 04↔05 field hygiene: drop false env names and placeholder versions. */
import type { InstallPlan } from '../../../core/installer/engine/index.js'
import type { InstallStageReport } from '../../../core/catalog/marketplace-types.js'

export const DIRTY_ENV_NAMES = new Set([
  'THE',
  'NAMED',
  'CORE',
  'HOST',
  'PORT',
  'PATH',
  'HOME',
  'USER',
  'USERNAME',
  'APPDATA',
  'TMP',
  'TEMP',
  'OS',
  'WINDIR',
  'PYTHON_PATH',
  'PYTHONPATH',
  'PWD',
  'SHELL',
  'TERM',
  'LANG',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
])

const ENV_NAME = /^[A-Z][A-Z0-9_]{1,63}$/
const PLACEHOLDER_VERSIONS = new Set(['0.0.0-src'])
// Azure FHIR's fixed source reads these exact spellings with os.environ.get.
export const CASE_SENSITIVE_ENV_NAMES = new Set(['fhirUrl', 'clientId', 'clientSecret', 'tenantId'])

/** 数据：环境引用名；算法：保留已核对的大小写名称，其余仍使用既有大写契约。 */
export function isLocalMcpEnvReference(name: string): boolean {
  return CASE_SENSITIVE_ENV_NAMES.has(name) || ENV_NAME.test(name) && isUsableEnvName(name)
}

export function isUsableEnvName(name: string): boolean {
  const text = name.trim().toUpperCase()
  return ENV_NAME.test(text) && !DIRTY_ENV_NAMES.has(text)
}

export function usableEnvNames(names: readonly string[] = []): string[] {
  return [...new Set(names.map(name => CASE_SENSITIVE_ENV_NAMES.has(name.trim()) ? name.trim() : name.trim().toUpperCase()).filter(isUsableEnvName))].sort()
}

export function isPlaceholderVersion(value: unknown): boolean {
  return PLACEHOLDER_VERSIONS.has(String(value || '').trim())
}

export function usableVersion(value: unknown): string | undefined {
  const text = String(value || '').trim()
  if (text === '' || isPlaceholderVersion(text)) return undefined
  return text
}

export function entryInstallIdentity(input: {
  package?: string
  version?: string
  revision?: string
  requiredArgs?: readonly string[]
  localUnits?: readonly string[]
}): string {
  return JSON.stringify({
    package: String(input.package || '').trim(),
    version: usableVersion(input.version) ?? '',
    revision: String(input.revision || '').trim(),
    requiredArgs: [...(input.requiredArgs ?? [])].map(item => String(item).trim()).filter(Boolean).sort(),
    localUnits: [...(input.localUnits ?? [])].map(item => String(item).trim()).filter(Boolean).sort(),
  })
}

const SHA = /^[a-f0-9]{40}$/

export function shouldRerunQa(input: {
  previousOk?: boolean
  previous?: { package?: string; version?: string; revision?: string }
  current?: { package?: string; version?: string; revision?: string }
  force?: boolean
}): boolean {
  if (input.force === true) return true
  if (input.previousOk !== true) return true
  const previous = input.previous ?? {}
  const current = input.current ?? {}
  const prevPkg = String(previous.package || '').trim()
  const currPkg = String(current.package || '').trim()
  if (prevPkg !== '' && currPkg !== '' && prevPkg !== currPkg) return true
  if ((usableVersion(previous.version) ?? '') !== (usableVersion(current.version) ?? '')) return true
  const prevSha = SHA.test(String(previous.revision || '')) ? String(previous.revision) : ''
  const currSha = SHA.test(String(current.revision || '')) ? String(current.revision) : ''
  return prevSha !== '' && currSha !== '' && prevSha !== currSha
}

export type QaReportOutcome = 'registry_ok' | 'source_ok' | 'configure' | 'failed'

/** Reject contradictory or unbound stage claims before report normalization or admission. */
export function parseInstallStageReport(value: unknown, plan?: InstallPlan): InstallStageReport {
  const object = (input: unknown, label: string): Record<string, unknown> => {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error(`${label} must be an object`)
    return input as Record<string, unknown>
  }
  const text = (input: unknown, label: string): string => {
    if (typeof input !== 'string' || input.trim() === '' || /[\u0000-\u001f\u007f]/.test(input)) throw new Error(`${label} must be nonempty text`)
    return input
  }
  const report = object(value, 'installation stages')
  if (report.schemaVersion !== 1) throw new Error('unsupported installation stage schemaVersion')
  const subject = object(report.subject, 'installation stage subject')
  if (!['skill', 'cli', 'mcp', 'dsh-plugin'].includes(String(subject.type))) throw new Error('invalid installation stage type')
  for (const key of ['requestedSource', 'resolvedSource']) text(subject[key], `installation stage ${key}`)
  for (const key of ['package', 'version', 'entrypoint', 'artifactDigest']) if (subject[key] !== undefined) text(subject[key], `installation stage ${key}`)
  if (subject.artifactDigest !== undefined && !/^(?:sha256:[a-f0-9]{64}|sha512-[A-Za-z0-9+/]+={0,2})$/.test(String(subject.artifactDigest))) throw new Error('installation stage artifact digest is invalid')
  if (subject.revision !== undefined && !/^[a-f0-9]{40}$/.test(String(subject.revision))) throw new Error('installation stages require a full immutable revision')
  if (String(subject.resolvedSource).startsWith('github:')) {
    const pinned = /#([a-f0-9]{40})$/.exec(String(subject.resolvedSource))
    if (pinned === null || pinned[1] !== subject.revision) {
      // Release binaries are immutable by their measured asset digest rather
      // than a Git checkout SHA. Only an actual resolved release plan may use
      // this branch; source package/Skill plans still require full commits.
      const release = plan?.type === 'cli' && plan.details.providerKind === 'github-release'
        && typeof plan.details.sha256 === 'string' && /^[a-f0-9]{64}$/.test(plan.details.sha256)
        && subject.artifactDigest === `sha256:${plan.details.sha256}`
        && typeof plan.details.version === 'string' && /^\d+(?:\.\d+)*(?:[-+][A-Za-z0-9.-]+)?$/.test(plan.details.version)
        && subject.version === plan.details.version
        && typeof plan.details.entrypoint === 'string' && plan.details.entrypoint !== ''
        && !/^(?:[\\/]|[A-Za-z]:)/.test(plan.details.entrypoint) && !plan.details.entrypoint.split(/[\\/]/).includes('..')
        && subject.entrypoint === plan.details.entrypoint
        && ['binary', 'archive'].includes(String(plan.details.artifactKind))
      if (!release) throw new Error('installation stage Git source and revision differ')
    }
  }
  const environment = object(report.environment, 'installation stage environment')
  if (!/^(win32|linux|darwin)-(x64|arm64)$/.test(String(environment.platform))) throw new Error('invalid installation stage platform')
  for (const key of ['node', 'python']) if (environment[key] !== undefined && !/^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(String(environment[key]))) throw new Error('installation stage runtime must use an exact version')
  if (environment.dependencyDigest !== undefined && !/^sha256:[a-f0-9]{64}$/.test(String(environment.dependencyDigest))) throw new Error('invalid installation stage dependency digest')
  const checkedAt = text(report.checkedAt, 'installation stage checkedAt')
  if (!Number.isFinite(Date.parse(checkedAt)) || new Date(checkedAt).toISOString() !== checkedAt) throw new Error('installation stage checkedAt must be a real UTC timestamp')
  for (const key of ['installationId', 'installedPath']) if (report[key] !== undefined) text(report[key], `installation stage ${key}`)
  for (const key of ['installation', 'activation', 'startup', 'business']) {
    const observation = object(report[key], `installation stage ${key}`)
    if (!['passed', 'failed', 'timeout', 'configure', 'unverified', 'not-applicable'].includes(String(observation.status))) throw new Error(`invalid ${key} stage status`)
    if (!Array.isArray(observation.evidence) || observation.evidence.some(item => typeof item !== 'string' || item.trim() === '' || /[\u0000-\u001f\u007f]/.test(item))) throw new Error(`invalid ${key} stage evidence`)
    if (observation.status === 'passed' && observation.evidence.length === 0) throw new Error(`passed ${key} stage requires actual evidence`)
    if (observation.reason !== undefined) text(observation.reason, `${key} stage reason`)
  }
  if (plan !== undefined) {
    const expected = {
      type: plan.type, requestedSource: plan.requestedSource, resolvedSource: plan.resolvedSource,
      revision: plan.revision ?? plan.details.revision, package: plan.details.packageName, version: plan.details.version,
      entrypoint: plan.details.bin ?? plan.details.entrypoint ?? plan.details.launchEntrypoint,
      artifactDigest: plan.details.integrity ?? plan.details.sourceIntegrity ?? (plan.details.sha256 === undefined ? undefined : `sha256:${String(plan.details.sha256).replace(/^sha256:/, '')}`),
    }
    for (const [key, expectedValue] of Object.entries(expected)) if (subject[key] !== expectedValue) throw new Error(`installation stage ${key} differs from the actual plan`)
  }
  return structuredClone(report) as unknown as InstallStageReport
}

/**
 * Derive qa_outcome from the current landed status, never from the cached
 * qa_outcome field. Success requires status=installed and a successful outcome.
 * Legacy installer rows omit outcome; only that absent/empty case may infer
 * source_ok/registry_ok from an explicit installed status and landed source.
 * An explicit failed, timed-out, or unknown outcome is never a legacy omission.
 */
export function qaOutcomeFrom05Row(row: {
  status?: unknown
  outcome?: unknown
  qa_outcome?: unknown
  resolvedSource?: unknown
  landed?: unknown
  stages?: unknown
  plan?: InstallPlan
  installationId?: unknown
  installedPath?: unknown
}): QaReportOutcome {
  const status = typeof row.status === 'string' ? row.status.trim() : ''
  if (status === 'configure') return 'configure'
  if (status !== 'installed') return 'failed'
  if (row.stages !== undefined) {
    let stages: InstallStageReport
    try { stages = parseInstallStageReport(row.stages, row.plan) } catch { return 'failed' }
    if (row.installationId !== undefined && stages.installationId !== row.installationId) return 'failed'
    if (row.installedPath !== undefined && stages.installedPath !== row.installedPath) return 'failed'
    const observed = [stages.installation, stages.activation, stages.startup]
    if (observed.some(stage => stage.status === 'configure')) return 'configure'
    if (observed.some(stage => ['failed', 'timeout'].includes(stage.status))) return 'failed'
    if (stages.installation.status !== 'passed' && !(stages.subject.type === 'mcp' && row.plan?.details.providerKind === 'remote' && stages.installation.status === 'not-applicable')) return 'failed'
    if (stages.activation.status !== 'passed') return 'failed'
    // An explicit file/package installation may intentionally omit startup.
    // Automatic admission separately requires startup and business evidence.
    if (!['passed', 'unverified', 'not-applicable'].includes(stages.startup.status)) return 'failed'
  }
  if (row.outcome !== undefined && row.outcome !== null && typeof row.outcome !== 'string') return 'failed'
  const outcome = typeof row.outcome === 'string' ? row.outcome.trim() : ''
  if (outcome === 'configure') return 'configure'
  if (!['', 'installed', 'registry_ok', 'source_ok'].includes(outcome)) return 'failed'
  const landed = row.landed !== null && typeof row.landed === 'object' && !Array.isArray(row.landed)
    ? row.landed as { specifier?: unknown }
    : undefined
  const resolved = String(row.resolvedSource || landed?.specifier || '')
  if (outcome === 'source_ok' || resolved.startsWith('github:')) return 'source_ok'
  return 'registry_ok'
}

export function normalizeQaReportRows<T extends Record<string, unknown>>(rows: readonly T[]): T[] {
  return rows.map(row => ({ ...row, qa_outcome: qaOutcomeFrom05Row(row) }))
}
