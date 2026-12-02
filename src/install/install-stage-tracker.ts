import type { InstallPlan } from './index.js'
import type { InstallStageObservation, InstallStageReport } from '../catalog/marketplace-types.js'
import type { RuntimeEvidenceEnvironment } from './runtime-evidence.js'
import { isInstallationTimeout } from './installation-evidence.js'
import { parseInstallStageReport } from '../ecosystem/pipeline-fields.js'

export interface InstallStageContext {
  mode?: 'installation' | 'startup'
  environment?: RuntimeEvidenceEnvironment
  checkedAt?: string
  installationId?: string
  installedPath?: string
  receiptPath?: string
  status?: 'planned' | 'installed' | 'configure' | 'failed' | 'timeout'
  failure?: unknown
  failureStage?: 'installation' | 'activation' | 'startup'
  /** Only supply milestones after the caller has actually checked their evidence. */
  observations?: Partial<Pick<InstallStageReport, 'installation' | 'activation' | 'startup' | 'business'>>
}

/**
 * Build a snapshot from measured milestones. Failed workflows do not imply that
 * installed bytes are absent. Paths alone are never accepted as completed QA.
 * This function does not execute a process or grant Catalog trust.
 */
export function createInstallStageReport(plan: InstallPlan, context: InstallStageContext = {}): InstallStageReport {
  const unverified = (): InstallStageObservation => ({ status: 'unverified', evidence: [] })
  const revision = plan.revision ?? plan.details.revision
  const subject: InstallStageReport['subject'] = {
    type: plan.type, requestedSource: plan.requestedSource, resolvedSource: plan.resolvedSource,
    ...(revision === undefined ? {} : { revision: String(revision) }),
    ...(plan.details.packageName === undefined ? {} : { package: plan.details.packageName }),
    ...(plan.details.version === undefined ? {} : { version: plan.details.version }),
    ...((plan.details.bin ?? plan.details.entrypoint ?? plan.details.launchEntrypoint) === undefined ? {} : { entrypoint: plan.details.bin ?? plan.details.entrypoint ?? plan.details.launchEntrypoint }),
    ...((plan.details.integrity ?? plan.details.sourceIntegrity ?? plan.details.sha256) === undefined ? {} : {
      artifactDigest: plan.details.integrity ?? plan.details.sourceIntegrity ?? `sha256:${String(plan.details.sha256).replace(/^sha256:/, '')}`,
    }),
  }
  const nodeProvider = /npm|node/.test(plan.details.providerKind ?? '') || plan.type === 'dsh-plugin'
  const environment: RuntimeEvidenceEnvironment = {
    platform: `${process.platform}-${process.arch}`,
    ...(nodeProvider ? { node: process.version } : {}),
    ...context.environment,
  }
  const report: InstallStageReport = {
    schemaVersion: 1, subject, environment, checkedAt: context.checkedAt ?? new Date().toISOString(),
    ...(context.installationId === undefined ? {} : { installationId: context.installationId }),
    ...(context.installedPath === undefined ? {} : { installedPath: context.installedPath }),
    installation: unverified(), activation: unverified(), startup: unverified(), business: unverified(),
  }
  if (plan.type === 'skill') report.startup = { status: 'not-applicable', evidence: [], reason: 'Skill file installation does not execute scripts or check business dependencies.' }
  if (plan.type === 'dsh-plugin') report.startup = { status: 'not-applicable', evidence: [], reason: 'Plugin package installation does not exercise an Agent workflow.' }
  const complete = context.status === 'installed' && context.receiptPath !== undefined && context.installedPath !== undefined
  if (complete) {
    report.installation = plan.type === 'mcp' && plan.details.providerKind === 'remote'
      ? { status: 'not-applicable', evidence: [], reason: 'A remote service has no local package installation.' }
      : { status: 'passed', evidence: [context.receiptPath!, context.installedPath!], reason: 'The installer completed the selected files/package and persisted its receipt.' }
    report.activation = plan.type === 'cli' && plan.details.activationScope === 'provider-only'
      ? {...unverified(),reason:'The provider is available, but the command is owned by another installation.'}
      : { status: 'passed', evidence: [context.receiptPath!, context.installedPath!], reason: plan.type === 'mcp'
      ? 'MCP launch configuration was written; service startup is a separate stage.'
      : 'The installer persisted the selected Skill directory, plugin profile or CLI activation.' }
    if (context.mode !== 'installation' && ['cli', 'mcp'].includes(plan.type)) {
      report.startup = { status: 'passed', evidence: [`startup-check:${context.installedPath!}`], reason: plan.type === 'mcp'
        ? 'The installed launch configuration completed initialize and tools/list.'
        : 'The installed CLI completed its selected startup smoke check.' }
    }
  }
  Object.assign(report, structuredClone(context.observations ?? {}))
  if (context.failureStage !== undefined && (context.status === 'failed' || context.status === 'timeout' || context.status === 'configure' || context.failure !== undefined)) {
    // Configuration detected before a package was installed says nothing about
    // the package stage. Preserve that uncertainty instead of claiming failure.
    const stage = context.failureStage
    const status = context.status === 'configure' ? 'configure' : context.status === 'timeout' || isInstallationTimeout(context.failure) ? 'timeout' : 'failed'
    report[stage] = { status, evidence: report[stage].evidence, reason: `The ${stage} stage ${status === 'configure' ? 'requires configuration' : status === 'timeout' ? 'exceeded its observed time limit' : 'failed'}; inspect the original diagnostic.` }
  }
  // Installation never produces business assertions, including when a caller
  // accidentally supplies a leftover successful business observation.
  report.business = unverified()
  return parseInstallStageReport(report, plan)
}
