import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { entryInstallRequest, findEntry, loadEntryIndex } from '../entry/entry-index.js'
import { installComponent, type InstallOptions, type InstallOutcome } from '../install/index.js'
import { planProfile, type CandidateCapability, type ProfileCandidate, type ProfileComponent, type ProfileMode, type ScientificTask } from './profile-planner.js'
import type { ProfileAttestation } from './profile-attestation.js'
import type { DelegationResult } from './workflow-delegation.js'
import { createTrajectoryRecorder, planTrajectoryContext, type TrajectoryRecorder, type WorkflowTrajectory, type CaptureKind } from './workflow-trajectory.js'

export type WorkflowEvent = {
  at: string
  stage: 'decompose' | 'search' | 'semantic-gate' | 'qualify' | 'select' | 'install' | 'profile-attest' | 'execute' | 'verify'
  capability?: string
  entryId?: string
  outcome: 'started' | 'passed' | 'rejected' | 'failed' | 'skipped'
  detail?: string
}

export interface QualifiedSelection {
  capability: string
  component: ProfileComponent
  installSource: string
  installOptions: InstallOptions
  installation?: InstallOutcome
}

export interface WorkflowResult {
  delegation?: DelegationResult
  trajectory?: WorkflowTrajectory
  trajectoryCoverage?: 'none'|'call-level'
  schemaVersion: 1
  kind: 'dsh-profile-workflow'
  id: string
  status: 'candidate' | 'qualified' | 'installed' | 'incomplete' | 'executed' | 'verified' | 'failed'
  candidate: ProfileCandidate
  selected: QualifiedSelection[]
  unresolved: string[]
  trace: WorkflowEvent[]
  issues: WorkflowIssue[]
  execution?: { output: string; stderr?: string; exitCode: number; dshProfile?: string; dshHome?: string }
  profileAttestation?: ProfileAttestation
  executionEnvironment?: { dshProfile: string; dshHome: string }
  verification?: { output: string; exitCode: number }
}

export interface WorkflowIssue {
  kind: 'catalog-gap' | 'semantic-mismatch' | 'provider-concentration' | 'cross-check-unavailable' | 'environment-block' | 'installability-gap' | 'installation-failure' | 'profile-mismatch' | 'execution-failure' | 'verification-failure'
  capability?: string
  entryId?: string
  detail: string
}

export interface WorkflowOptions {
  trajectoryCapture?: CaptureKind
  mode?: ProfileMode
  limit?: number
  maxAttemptsPerCapability?: number
  plan?: typeof planProfile
  qualify?: (component: ProfileComponent) => Promise<{ source: string; options: InstallOptions; outcome: InstallOutcome }>
  install?: (selection: QualifiedSelection) => Promise<InstallOutcome>
  execute?: (selected: QualifiedSelection[], task: ScientificTask, context:{trajectory:TrajectoryRecorder}) => Promise<{ output: string; stderr?: string; exitCode: number; dshProfile?: string; dshHome?: string }>
  attest?: (selected: QualifiedSelection[]) => Promise<ProfileAttestation>
  delegate?: (selected: QualifiedSelection[], task: ScientificTask, context: { trajectory: TrajectoryRecorder }) => Promise<DelegationResult>
  verify?: (execution: { output: string; exitCode: number }) => Promise<{ output: string; exitCode: number }>
}

function record(trace: WorkflowEvent[], stage: WorkflowEvent['stage'], outcome: WorkflowEvent['outcome'], detail?: string, capability?: string, entryId?: string): void {
  trace.push({ at: new Date().toISOString(), stage, outcome, ...(detail === undefined ? {} : { detail }), ...(capability === undefined ? {} : { capability }), ...(entryId === undefined ? {} : { entryId }) })
}

function errorDetail(error: unknown): string {
  const values: string[] = []
  let current: unknown = error
  for (let depth = 0; depth < 5 && current !== undefined; depth += 1) {
    if (current instanceof Error) {
      values.push(current.message)
      current = (current as Error & { cause?: unknown }).cause
    } else {
      values.push(String(current))
      break
    }
  }
  return values.join(': ')
}

function isEnvironmentFailure(detail: string): boolean {
  return /fetch failed|network|econn|enotfound|eai_again|etimedout|socket|tls|certificate/i.test(detail)
}

function providerConcentrationIssue(candidate: ProfileCandidate, selected: QualifiedSelection[]): WorkflowIssue | undefined {
  if (candidate.mode !== 'ecosystem' && candidate.mode !== 'all') return undefined
  const providers = [...new Set(selected.map(item => item.component.provider))]
  const hasIndependentAlternatives = candidate.candidates.some(group => group.matches.some(item => !item.provider.includes('tooluniverse') && !item.provider.includes('mims-harvard')))
  if (providers.length !== 1 || !hasIndependentAlternatives) return undefined
  return { kind: 'provider-concentration', detail: `All ${selected.length} selected components come from ${providers[0]} although independent alternatives exist; no cross-provider check was selected` }
}

function componentRequirement(candidate: ProfileCandidate, capability: CandidateCapability): number {
  const baseline = Math.max(1, capability.minComponents)
  return candidate.mode === 'hybrid' || (candidate.mode !== 'tooluniverse' && capability.independentCrossCheck) ? Math.max(2, baseline) : baseline
}

function selectionSide(candidate: ProfileCandidate, capability: CandidateCapability, component: ProfileComponent): string {
  if (candidate.mode === 'hybrid') return component.provider.includes('tooluniverse') || component.provider.includes('mims-harvard') ? 'tooluniverse' : 'independent'
  if (candidate.mode !== 'tooluniverse' && capability.independentCrossCheck) return component.provider
  return 'unconstrained'
}

function semanticFit(task: ScientificTask, capability: CandidateCapability, component: ProfileComponent): string | undefined {
  const context = `${task.question} ${(task.inputs ?? []).join(' ')} ${(task.outputs ?? []).join(' ')}`.toLowerCase()
  const identity = `${component.entryId} ${component.name}`.toLowerCase()
  if (capability.id === 'clinical_variant_interpretation' && /cpic|pharmgkb|clopidogrel|pharmacogen|drug.response|药物基因组/.test(context) && /genebe|acmg/.test(identity)) {
    return 'ACMG pathogenicity classification cannot answer a pharmacogenomic drug-response question'
  }
  if (capability.id === 'clinical_variant_interpretation' && /cpic|pharmgkb|clopidogrel|pharmacogen|drug.response|药物基因组/.test(context) && /clingenar|clingenallele/.test(identity)) {
    return 'ClinGen allele identity lookup does not establish pharmacogenomic star-allele function or drug response'
  }
  if (capability.id === 'pharmacogenomic_allele_mapping' && /pharmvar_list_genes|ensemblvar_get_population|litvar_get_variant/.test(identity)) {
    return 'gene listing, population-frequency lookup, or general variant detail does not map a PGx variant to star-allele function'
  }
  if (capability.id === 'metabolizer_phenotype' && /pharmvar_list_genes|cpic_list_guidelines|cpic_get_gene_info|cpic_get_drug_info/.test(identity)) {
    return 'gene listing, guideline index, or drug metadata does not map allele function to a metabolizer phenotype'
  }
  if (capability.id === 'pharmacogenomic_guideline' && /pharmvar_list_genes|pharmvar_get_alleles|staralleles_search|cpic_get_gene_info|cpic_get_drug_info/.test(identity)) {
    return 'allele or gene metadata does not provide a drug-specific CPIC/FDA recommendation'
  }
  if (capability.id === 'genetic_constraint' && /variant|变异|rs\d/.test(context) && /constraint|lof/.test(identity) && !/gene constraint|genetic constraint|基因约束/.test(context)) {
    return 'gene-level constraint cannot substitute for variant-level population frequency'
  }
  return undefined
}

async function defaultQualify(component: ProfileComponent): Promise<{ source: string; options: InstallOptions; outcome: InstallOutcome }> {
  const index = await loadEntryIndex()
  const entry = findEntry(index, component.entryId)
  if (entry === undefined) throw new Error('entry is absent from the current index')
  if (entry.trust !== 'formal') throw new Error('entry has no formal reviewed install target')
  const request = entryInstallRequest(entry)
  const options: InstallOptions = {
    type: request.type,
    dryRun: true,
    entryTrust: entry.trust,
    ...(request.profile === undefined ? {} : { profile: request.profile }),
    ...(request.serverName === undefined ? {} : { serverName: request.serverName }),
    ...(request.mcpToolSelection === undefined ? {} : { mcpToolSelection: request.mcpToolSelection }),
    ...(request.mcpExpectedTool === undefined ? {} : { mcpExpectedTool: request.mcpExpectedTool }),
  }
  const outcome = await installComponent(request.source, options)
  if ((outcome.plan.installability !== undefined && outcome.plan.installability !== 'ready') || outcome.plan.requiresAllowUnreviewed) throw new Error(`install target is ${outcome.plan.installability ?? 'unreviewed'}`)
  return { source: request.source, options, outcome }
}

/** A bounded state graph: plan -> semantic gate -> install dry-run -> fallback -> optional execute/verify. */
export async function runProfileWorkflow(task: ScientificTask, options: WorkflowOptions = {}): Promise<WorkflowResult> {
  if (options.delegate && (options.execute || options.verify)) throw new Error('provide delegate or legacy execute/verify hooks, not both')
  const trace: WorkflowEvent[] = []
  const issues: WorkflowIssue[] = []
  const environmentBlockedTargets = new Map<string, string>()
  record(trace, 'decompose', 'started')
  const candidate = await (options.plan ?? planProfile)(task, { ...(options.mode === undefined ? {} : { mode: options.mode }), limit: Math.max(options.limit ?? 5, 20) })
  record(trace, 'decompose', 'passed', `${candidate.capabilities.length} capabilities`)
  record(trace, 'search', 'passed', `${candidate.candidates.length} candidate groups`)
  const selected: QualifiedSelection[] = []
  const unresolved: string[] = []
  const attempts = options.maxAttemptsPerCapability ?? 20
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 20) throw new Error('maxAttemptsPerCapability must be 1..20')
  for (const group of candidate.candidates) {
    let count = 0
    let chosen = 0
    let capabilityFailedOnlyByEnvironment = false
    const need = componentRequirement(candidate, group.capability)
    const chosenSides = new Set<string>()
    for (const component of group.matches) {
      if (chosen >= need || count >= attempts) break
      const side = selectionSide(candidate, group.capability, component)
      if ((candidate.mode === 'hybrid' || (candidate.mode !== 'tooluniverse' && group.capability.independentCrossCheck)) && chosenSides.has(side)) continue
      count += 1
      const mismatch = semanticFit(task, group.capability, component)
      if (mismatch !== undefined) {
        record(trace, 'semantic-gate', 'rejected', mismatch, group.capability.id, component.entryId)
        issues.push({ kind: 'semantic-mismatch', capability: group.capability.id, entryId: component.entryId, detail: mismatch })
        continue
      }
      record(trace, 'semantic-gate', 'passed', undefined, group.capability.id, component.entryId)
      const targetKey = component.installTarget ?? component.provider
      const priorEnvironmentBlock = environmentBlockedTargets.get(targetKey)
      if (priorEnvironmentBlock !== undefined) {
        capabilityFailedOnlyByEnvironment = true
        record(trace, 'qualify', 'skipped', `shared install target previously blocked by environment: ${priorEnvironmentBlock}`, group.capability.id, component.entryId)
        continue
      }
      try {
        const qualified = await (options.qualify ?? defaultQualify)(component)
        if (qualified.outcome.status !== 'planned') throw new Error('qualification must be a dry-run')
        const selection: QualifiedSelection = { capability: group.capability.id, component, installSource: qualified.source, installOptions: qualified.options }
        record(trace, 'qualify', 'passed', qualified.outcome.plan.verification, group.capability.id, component.entryId)
        selected.push(selection)
        chosenSides.add(side)
        chosen += 1
      } catch (error) {
        const detail = errorDetail(error)
        const environmental = isEnvironmentFailure(detail)
        issues.push({ kind: environmental ? 'environment-block' : 'installability-gap', capability: group.capability.id, entryId: component.entryId, detail })
        record(trace, 'qualify', 'failed', detail, group.capability.id, component.entryId)
        if (environmental) {
          capabilityFailedOnlyByEnvironment = true
          environmentBlockedTargets.set(targetKey, detail)
        }
      }
    }
    if (group.matches.length === 0) issues.push({ kind: 'catalog-gap', capability: group.capability.id, detail: 'No catalog candidates matched this capability' })
    if (chosen < need) {
      unresolved.push(group.capability.id)
      if (capabilityFailedOnlyByEnvironment) issues.push({ kind: 'environment-block', capability: group.capability.id, detail: 'Candidate qualification could not be completed because the shared install target was unreachable' })
      else if (group.matches.length > 0 && !issues.some(issue => issue.capability === group.capability.id && issue.kind === 'semantic-mismatch')) issues.push({ kind: 'installability-gap', capability: group.capability.id, detail: `Only ${chosen}/${need} candidate(s) passed qualification${options.install === undefined ? '' : ' and installation'}` })
    }
    record(trace, 'select', chosen === need ? 'passed' : 'failed', `${chosen}/${need} qualified components`, group.capability.id)
    if (group.capability.independentCrossCheck && candidate.mode === 'tooluniverse') issues.push({ kind: 'cross-check-unavailable', capability: group.capability.id, detail: 'ToolUniverse-only mode intentionally excludes independent sources; this benchmark condition cannot satisfy the contract cross-check requirement' })
    if (group.capability.independentCrossCheck && candidate.mode === 'ecosystem') issues.push({ kind: 'cross-check-unavailable', capability: group.capability.id, detail: 'legacy ecosystem mode does not enforce an independent-provider cross-check; use all or hybrid mode for that criterion' })
    if (group.capability.independentCrossCheck && candidate.mode === 'all' && new Set(selected.filter(item => item.capability === group.capability.id).map(item => item.component.provider)).size < 2) issues.push({ kind: 'cross-check-unavailable', capability: group.capability.id, detail: 'the shared all-components pool did not yield two qualified independent providers for this capability' })
  }
  const id = `workflow-${createHash('sha256').update(JSON.stringify({ task, mode: candidate.mode, selected: selected.map(item => item.component.entryId) })).digest('hex').slice(0, 16)}`
  const result: WorkflowResult = { schemaVersion: 1, kind: 'dsh-profile-workflow', id, status: unresolved.length === 0 ? 'qualified' : 'incomplete', candidate, selected, unresolved, trace, issues }
  const trajectory=createTrajectoryRecorder({...planTrajectoryContext(candidate),...(options.trajectoryCapture?{capture:options.trajectoryCapture}:{})})
  try {
    const concentration = providerConcentrationIssue(candidate, selected)
    if (concentration !== undefined) issues.push(concentration)
    if (unresolved.length > 0 || options.install === undefined) return result

    // Complete all qualification first; only then mutate the user's installation.
    const qualifiedByEntry = new Map(selected.map(item => [item.component.entryId, item]))
    const installedSelections: QualifiedSelection[] = []
    for (const group of candidate.candidates) {
        const need = componentRequirement(candidate, group.capability)
      const chosenSides = new Set<string>()
      let chosen = 0
      let count = 0
      for (const component of group.matches) {
        if (chosen >= need || count >= attempts) break
        const side = selectionSide(candidate, group.capability, component)
        if ((candidate.mode === 'hybrid' || (candidate.mode !== 'tooluniverse' && group.capability.independentCrossCheck)) && chosenSides.has(side)) continue
        count += 1
        const targetKey = component.installTarget ?? component.provider
        const priorEnvironmentBlock = environmentBlockedTargets.get(targetKey)
        if (priorEnvironmentBlock !== undefined) {
          record(trace, 'install', 'skipped', `shared install target previously blocked by environment: ${priorEnvironmentBlock}`, group.capability.id, component.entryId)
          continue
        }

        let selection = qualifiedByEntry.get(component.entryId)
        if (selection === undefined) {
          const mismatch = semanticFit(task, group.capability, component)
          if (mismatch !== undefined) {
            record(trace, 'semantic-gate', 'rejected', mismatch, group.capability.id, component.entryId)
            issues.push({ kind: 'semantic-mismatch', capability: group.capability.id, entryId: component.entryId, detail: mismatch })
            continue
          }
          try {
            const qualified = await (options.qualify ?? defaultQualify)(component)
            if (qualified.outcome.status !== 'planned') throw new Error('qualification must be a dry-run')
            selection = { capability: group.capability.id, component, installSource: qualified.source, installOptions: qualified.options }
            record(trace, 'qualify', 'passed', qualified.outcome.plan.verification, group.capability.id, component.entryId)
          } catch (error) {
            const detail = errorDetail(error)
            const environmental = isEnvironmentFailure(detail)
            issues.push({ kind: environmental ? 'environment-block' : 'installability-gap', capability: group.capability.id, entryId: component.entryId, detail })
            record(trace, 'qualify', 'failed', detail, group.capability.id, component.entryId)
            if (environmental) environmentBlockedTargets.set(targetKey, detail)
            continue
          }
        }

        try {
          const installation = await options.install(selection)
          if (installation.status !== 'installed') throw new Error('installation did not complete')
          selection.installation = installation
          installedSelections.push(selection)
          chosenSides.add(side)
          chosen += 1
          record(trace, 'install', 'passed', installation.installationId, group.capability.id, component.entryId)
        } catch (error) {
          const detail = errorDetail(error)
          const environmental = isEnvironmentFailure(detail)
          issues.push({ kind: environmental ? 'environment-block' : 'installation-failure', capability: group.capability.id, entryId: component.entryId, detail })
          record(trace, 'install', 'failed', detail, group.capability.id, component.entryId)
          if (environmental) environmentBlockedTargets.set(targetKey, detail)
        }
      }
      if (chosen < need) {
        result.unresolved.push(group.capability.id)
        issues.push({ kind: 'installation-failure', capability: group.capability.id, detail: `Only ${chosen}/${need} components installed; any earlier successful installs remain installed` })
      }
    }
    result.selected = installedSelections
    result.status = result.unresolved.length === 0 ? 'installed' : 'incomplete'
    issues.splice(0, issues.length, ...issues.filter(issue => issue.kind !== 'provider-concentration'))
    const installedConcentration = providerConcentrationIssue(candidate, installedSelections)
    if (installedConcentration !== undefined) result.issues.push(installedConcentration)
    if (result.unresolved.length > 0) return result
    if (options.execute === undefined && options.delegate === undefined) return result
    if (options.attest !== undefined) {
      const attestation = await options.attest(installedSelections)
      result.profileAttestation = attestation
      record(trace, 'profile-attest', attestation.passed ? 'passed' : 'failed', `checked ${attestation.checkedMcpComponents} MCP components${attestation.issues.length ? `; ${attestation.issues.join('; ')}` : ''}`)
      if (!attestation.passed) {
        result.status = 'failed'
        issues.push({ kind: 'profile-mismatch', detail: attestation.issues.join('; ') })
        return result
      }
    }
    if (options.delegate !== undefined) {
      const delegation = await options.delegate(installedSelections, task, { trajectory })
      result.delegation = delegation
      if (delegation.execution !== undefined) result.execution = delegation.execution
      if (delegation.verification !== undefined) result.verification = { output: JSON.stringify(delegation.verification), exitCode: delegation.verification.passed ? 0 : 1 }
      for (const round of delegation.rounds) {
        record(trace, 'execute', round.execution.exitCode === 0 ? 'passed' : 'failed', `round=${round.round}; exit=${round.execution.exitCode}`)
        if (round.verification) record(trace, 'verify', round.verification.passed ? 'passed' : 'failed', `round=${round.round}; checks only, not scientific validation`)
      }
      result.status = delegation.outcome === 'complete' ? 'verified' : delegation.outcome === 'failed' ? 'failed' : 'incomplete'
      if (delegation.outcome !== 'complete') issues.push({ kind: delegation.execution?.exitCode !== 0 ? 'execution-failure' : 'verification-failure', detail: delegation.stopReason })
      return result
    }
    let execution: NonNullable<WorkflowResult['execution']>
    try { execution = await options.execute!(installedSelections, task, {trajectory}) }
    catch { execution = {output:'',stderr:'Executor threw; recorded calls are retained in trajectory.',exitCode:1} }
    result.execution = execution
    record(trace, 'execute', execution.exitCode === 0 ? 'passed' : 'failed', `exit=${execution.exitCode}`)
    if (execution.exitCode !== 0) { result.status = 'failed'; issues.push({ kind: 'execution-failure', detail: `exit=${execution.exitCode}` }); return result }
    result.status = 'executed'
    if (options.verify === undefined) { record(trace, 'verify', 'skipped', 'no task-specific scientific verifier supplied'); return result }
    let verification: NonNullable<WorkflowResult['verification']>
    try { verification = await options.verify(execution) }
    catch { verification = {output:'Task verifier threw; task verification failed.',exitCode:1} }
    result.verification = verification
    record(trace, 'verify', verification.exitCode === 0 ? 'passed' : 'failed', `exit=${verification.exitCode}`)
    result.status = verification.exitCode === 0 ? 'verified' : 'failed'
    if (verification.exitCode !== 0) issues.push({ kind: 'verification-failure', detail: `exit=${verification.exitCode}` })
    return result
  } finally {
    result.trajectory=trajectory.snapshot()
    result.trajectoryCoverage=result.trajectory.calls.length?'call-level':'none'
  }
}

export async function writeWorkflow(result: WorkflowResult, path: string): Promise<void> {
  const target = resolve(path)
  await mkdir(resolve(target, '..'), { recursive: true })
  await writeFile(target, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
}
