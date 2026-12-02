import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { assertWorkflowPath } from './workflow-delegation.js'
import { loadWorkflowArchive, deriveContextFieldNavigation } from './workflow-context.js'
import { createWorkflowAssessmentBinding, readWorkflowAssessment, type AssessmentFile, type WorkflowAssessmentBinding } from './workflow-assessment.js'

export interface WorkflowResultOptions { assessment?: AssessmentFile; delivery?: AssessmentFile }
export type WorkflowResultAction = 'preserve-field' | 'read-existing-evidence' | 'obtain-evidence' | 'qualify-evidence' | 'revise-field' | 'request-assessment' | 'inspect-field' | 'report-gap'
export interface WorkflowLocalDeliveryReceipt {
  schemaVersion: 1
  kind: 'dsh-workflow-local-delivery-receipt'
  binding: WorkflowAssessmentBinding
  deliveredAt: string
  artifacts: AssessmentFile[]
}
/** Build a receipt draft for already accessible sealed local files; no copying or delivery side effect. */
export async function createWorkflowLocalDeliveryReceipt(statePath: string): Promise<WorkflowLocalDeliveryReceipt> {
  const archive = await loadWorkflowArchive(statePath), binding = await createWorkflowAssessmentBinding(statePath)
  if (binding.stateSha256 !== archive.stateSha256 || !archive.result.reportPath || !binding.report) throw Error('local delivery requires the bound current report')
  const artifacts: AssessmentFile[] = [{ path: resolve(archive.result.reportPath), sha256: binding.report.sha256 }]
  if (archive.result.manifestPath && binding.manifest) artifacts.push({ path: resolve(archive.result.manifestPath), sha256: binding.manifest.sha256 })
  return { schemaVersion: 1, kind: 'dsh-workflow-local-delivery-receipt', binding, deliveredAt: new Date().toISOString(), artifacts }
}
const hash = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
function reference(ref: AssessmentFile): void {
  if (!object(ref) || Object.keys(ref).some(key => !['path', 'sha256'].includes(key)) || typeof ref.path !== 'string' || !ref.path || typeof ref.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(ref.sha256)) throw Error('invalid workflow result reference')
}
async function referencedBytes(ref: AssessmentFile, max: number): Promise<Buffer> {
  reference(ref); await assertWorkflowPath(ref.path)
  if ((await lstat(ref.path)).size > max) throw Error('workflow result referenced file exceeds bound')
  const bytes = await readFile(ref.path)
  if (hash(bytes) !== ref.sha256) throw Error('workflow result referenced file digest changed')
  return bytes
}
async function deliveryView(binding: WorkflowAssessmentBinding, ref?: AssessmentFile) {
  if (!ref) return { status: 'not-recorded' as const, boundary: 'No delivery receipt was supplied. No recipient acknowledgement is inferred.' }
  const receipt: unknown = JSON.parse((await referencedBytes(ref, 2_000_000)).toString('utf8'))
  if (!object(receipt) || Object.keys(receipt).some(key => !['schemaVersion', 'kind', 'binding', 'deliveredAt', 'artifacts'].includes(key)) || receipt.schemaVersion !== 1 || receipt.kind !== 'dsh-workflow-local-delivery-receipt' || !isDeepStrictEqual(receipt.binding, binding) || typeof receipt.deliveredAt !== 'string' || !Number.isFinite(Date.parse(receipt.deliveredAt)) || !Array.isArray(receipt.artifacts) || !receipt.artifacts.length || receipt.artifacts.length > 20) throw Error('invalid or cross-state workflow delivery receipt')
  const allowed = new Set([binding.report?.sha256, binding.manifest?.sha256].filter(Boolean)), artifacts: AssessmentFile[] = []
  for (const value of receipt.artifacts) {
    if (!object(value)) throw Error('invalid delivered artifact')
    const artifact = value as unknown as AssessmentFile
    await referencedBytes(artifact, 32 * 1024 * 1024)
    if (!allowed.has(artifact.sha256)) throw Error('delivered artifact is not the bound report or manifest')
    artifacts.push({ path: resolve(artifact.path), sha256: artifact.sha256 })
  }
  if (!binding.report || !artifacts.some(artifact => artifact.sha256 === binding.report!.sha256)) throw Error('delivery receipt omits the current bound report')
  return { status: 'local-artifacts-verified' as const, receiptRef: { path: resolve(ref.path), sha256: ref.sha256 }, deliveredAt: receipt.deliveredAt, artifacts, boundary: 'Only local report/manifest bytes were verified; no remote recipient acknowledgement, execution or scientific validity is implied.' }
}

/** Explicit read-only composition. Never discovers a latest assessor or mutates a sealed run. */
export async function readWorkflowResult(statePath: string, options: WorkflowResultOptions = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(key => !['assessment', 'delivery'].includes(key))) throw Error('invalid workflow result options')
  if (options.assessment !== undefined) reference(options.assessment)
  if (options.delivery !== undefined) reference(options.delivery)
  const archive = await loadWorkflowArchive(statePath), binding = await createWorkflowAssessmentBinding(statePath)
  if (binding.stateSha256 !== archive.stateSha256) throw Error('workflow result state changed while reading')
  const reviewed = await readWorkflowAssessment(statePath, options.assessment), semantic = reviewed.summary
  const delivery = await deliveryView(binding, options.delivery)
  // Re-read the binding after all dependent reads to reject changing subjects.
  if (!isDeepStrictEqual(binding, await createWorkflowAssessmentBinding(statePath))) throw Error('workflow result subject changed while reading')
  const invalid = new Set(semantic.invalidatedFields), preservable = new Set(semantic.preservableFields)
  const verdicts = new Map(reviewed.assessment?.fieldVerdicts.map(item => [item.field, item]) ?? [])
  const unassessed = new Set(archive.context.fields.filter(field => !verdicts.has(field.key) || verdicts.get(field.key)!.status === 'not-evaluated').map(field => field.key))
  // A supported child cannot bypass an explicitly unassessed prerequisite.
  const pendingDependencies = new Set(unassessed)
  let changed = true
  while (changed) { changed = false; for (const edge of reviewed.assessment?.dependencies ?? []) if (pendingDependencies.has(edge.from) && !pendingDependencies.has(edge.to)) { pendingDependencies.add(edge.to); changed = true } }
  // Unassessed means preservation is blocked; it does not establish a wrong answer.
  const revisionRequired = new Set(reviewed.assessment?.fieldVerdicts.filter(item => item.status === 'unsupported' || item.status === 'uncertain').map(item => item.field) ?? [])
  for (const finding of reviewed.assessment?.findings ?? []) if (finding.severity === 'blocking') for (const field of finding.fields) revisionRequired.add(field)
  changed = true
  while (changed) { changed = false; for (const edge of reviewed.assessment?.dependencies ?? []) if (revisionRequired.has(edge.from) && !revisionRequired.has(edge.to)) { revisionRequired.add(edge.to); changed = true } }
  const fields = archive.context.fields.map(field => {
    const navigation = deriveContextFieldNavigation(field, archive.context.artifacts)
    const scientificStatus = verdicts.get(field.key)?.status ?? 'not-evaluated'
    let action: WorkflowResultAction, reason: string
    if (pendingDependencies.has(field.key) && scientificStatus === 'supported') { action = 'request-assessment'; reason = 'An explicit prerequisite has not been assessed; this dependent field cannot yet be preserved.' }
    else if (preservable.has(field.key) && field.preservable) { action = 'preserve-field'; reason = 'Bound external support and current program checks permit preservation; this is not a new source review.' }
    else if (navigation.evidenceState === 'source-rejected') { action = 'qualify-evidence'; reason = navigation.actionReason ?? 'Correct the field source binding or provide qualified evidence; do not blindly repeat discovery.' }
    else if (navigation.evidenceState === 'missing-source') { action = archive.context.artifacts.length ? 'read-existing-evidence' : 'inspect-field'; reason = 'Field-specific evidence is missing. Inspect the answer, existing material and attribution before deciding whether more research is necessary; a supported partial answer may retain this gap.' }
    else if (navigation.evidenceState === 'available-unread') { action = 'read-existing-evidence'; reason = navigation.actionReason ?? 'Inspect existing field evidence before requesting more material.' }
    else if (invalid.has(field.key) && revisionRequired.has(field.key)) { action = 'revise-field'; reason = 'An explicit unsupported/uncertain verdict, blocking finding or its dependency closure requires revision. Preserve unrelated supported fields.' }
    else if (navigation.evidenceState === 'wording-revision') { action = 'revise-field'; reason = navigation.actionReason ?? 'An explicit wording-only issue requires local revision.' }
    else { action = 'request-assessment'; reason = navigation.actionReason ?? 'Available material or program checks do not establish semantic support.' }
    const suggestedActions: WorkflowResultAction[] = action === 'preserve-field' ? [action]
      : [...new Set<WorkflowResultAction>([action, ...(archive.context.artifacts.length ? ['read-existing-evidence' as const] : []), ...(navigation.evidenceState === 'missing-source' ? ['revise-field' as const, 'obtain-evidence' as const] : []), 'report-gap'])]
    return { ...field, ...navigation, programPreservable: field.preservable, evidenceNextAction: navigation.nextAction, nextAction: action, scientificStatus, preservable: action === 'preserve-field', action, reason, suggestedActions, allowedActions: [action] }
  })
  const executionStatus = archive.result.outcome === 'blocked' ? 'blocked' : archive.result.outcome === 'needs-input' ? 'needs-input' : archive.result.outcome === 'failed' ? 'failed' : semantic.execution.status
  const failed = ['blocked', 'needs-input', 'failed', 'unknown'].includes(executionStatus) || semantic.evidenceChecks.status === 'failed' || semantic.status === 'failed'
  const supported = archive.result.outcome === 'complete' && semantic.status === 'passed' && semantic.evidenceChecks.status === 'passed' && executionStatus === 'succeeded'
  const overall = failed ? 'blocked' : supported ? delivery.status === 'local-artifacts-verified' ? 'complete' : 'ready-for-delivery' : semantic.status === 'not-evaluated' && semantic.evidenceChecks.status === 'passed' ? 'needs-assessment' : 'partial'
  return {
    schemaVersion: 1 as const, kind: 'dsh-workflow-result' as const, binding,
    ...(reviewed.assessmentRef ? { assessmentRef: reviewed.assessmentRef } : {}),
    execution: { status: executionStatus, processStatus: semantic.execution.status, outcome: archive.result.outcome, stopReason: archive.result.stopReason },
    evidence: semantic.evidenceChecks,
    semantic: { ...semantic, fieldVerdicts: reviewed.assessment?.fieldVerdicts ?? [], dependencies: reviewed.assessment?.dependencies ?? [] },
    delivery, overall, fields, remainingGoals: semantic.remainingGoals, invalidatedFields: semantic.invalidatedFields,
    preservableFields: fields.filter(field => field.preservable).map(field => field.key),
    actionGuidance: 'advisory-not-permissions' as const,
    suggestedActions: [...new Set(fields.flatMap(field => field.suggestedActions)), ...(supported && delivery.status === 'not-recorded' ? ['deliver-local-report'] : [])],
    allowedActions: [...new Set(fields.map(field => field.action)), ...(supported && delivery.status === 'not-recorded' ? ['deliver-local-report'] : [])],
    boundary: 'Program checks, external assessor claims and local delivery receipts are separate. No automatic execution, reflection, publication, budget authority or clinical validation.',
    automaticReplay: false as const, executionAuthorityGranted: false as const, budgetAuthorityGranted: false as const,
  }
}
