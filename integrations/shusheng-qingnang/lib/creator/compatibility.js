// This is an authored/test target, not a measurement of the active remote Host.
import { inspectSourceContract } from './source-contract.js'
export const COMPATIBILITY_TARGET = '0.2.2-alpha.2'
// Range written into generated bundles: the 0.2.2 line only. DSH 0.2.3 replaced the tool APIs Creator depends on (tools.definitions).
export const COMPATIBILITY_RANGE = '>=0.2.2-alpha.2 <0.2.3-0'
export const SOURCE_BASELINE = 'DSH Desktop app.asar / @deepseek-ai packages 0.2.2-alpha.2'
export const COMPATIBILITY_EVIDENCE = 'Installed package source audit; live Host activation and real-model trials are separate verification levels.'

export const EVIDENCE_REVISION = 7
export const isLegacyTool = name => /^qingnang_/.test(name) || name === 'medical_ecosystem'

// Derived views only: never migrate a saved definition or historic receipt.
export function versionReview(version, runs = []) {
  const spec = version.bundle?.spec ?? {}
  const related = runs.filter(r => r.versionId === version.id)
  const legacyTools = [...new Set(related.flatMap(r => r.run?.evidence?.toolSet ?? []).map(t => t.name).filter(isLegacyTool))]
  const issues = []
  const sourceContract = inspectSourceContract(spec)
  if(sourceContract.status === 'failed') issues.push('generated-source-contract-failed')
  if(version.quarantine) issues.push('bundle-quarantined')
  if (version.preflight?.evidenceRevision !== EVIDENCE_REVISION) issues.push('startup-recheck-needed')
  else if (version.preflight.status !== 'passed') issues.push(version.preflight.status === 'deferred' ? 'authenticated-startup-deferred' : 'startup-check-failed')
  if (legacyTools.length) issues.push('historical-legacy-tools')
  if (!(spec.artifactChecks ?? []).length) issues.push('artifact-checks-not-declared')
  return {evidenceRevision: EVIDENCE_REVISION, status: issues.length ? 'review-needed' : 'current', issues, legacyTools, sourceContract,
    historicalResultsPreserved: true, automaticMigration: false, businessVerified: false}
}

export function componentLifecycle(jobs, spec = {}) {
  const selected = new Set([...(spec.skills ?? []), ...(spec.mcps ?? []), ...(spec.clis ?? []), ...(spec.bindings ?? [])].map(b => b.entryId))
  return jobs.map(job => ({operationId: job.operationId, entryId: job.entryId, preparation: job.status,
    configurationRequired: job.status === 'requires-configuration', configurationAvailable: job.result?.adapter?.configurable === true,
    adapterSupported: job.result?.adapter?.supported ?? null, boundInSpec: selected.has(job.entryId), businessVerified: false,
    next: job.status === 'requires-configuration' ? job.result?.adapter?.configurable ? 'user-api-settings' : 'inspect-configuration-or-adapter-gap'
      : job.status === 'completed' ? selected.has(job.entryId) ? 'verify-selected-capability-in-task' : 'select-binding-or-record-omission'
        : ['failed','binding-failed','outcome-unknown'].includes(job.status) ? 'inspect-receipt-before-retry' : 'inspect-job'}))
}
