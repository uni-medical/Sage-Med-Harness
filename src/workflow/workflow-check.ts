import { createHash } from 'node:crypto'
import { lstat, open } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { assertIntakePath } from '../entry/entry-intake-state.js'
import { validateTaskContract, type TaskContract } from '../metaharness/task-contract.js'
import { verifyEvidenceReport, type EvidenceArtifact, type EvidenceReport, type EvidenceVerification } from '../relations/evidence-verifier.js'

export interface WorkflowCheckInput {
  contractPath: string
  reportPath: string
  manifestPath: string
  artifactRoot: string
  expectedBindings?: { contractSha256?: string; reportSha256?: string; manifestSha256?: string }
}
export const workflowCheckBounds = Object.freeze({ jsonBytes: 2_000_000, artifactBytes: 32 * 1024 * 1024, artifacts: 500 })
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

/** Read-only path checks include ancestors; no host-supplied file becomes a runtime attestation. */
async function regularPath(path: string, directory = false): Promise<void> {
  const target = resolve(path)
  await assertIntakePath(target, 'workflow-check inputs must be regular paths without symlinks')
  const info = await lstat(target)
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())) throw Error('workflow-check inputs must be regular paths without symlinks')
}
async function jsonInput(path: string, expected?: string) {
  if (typeof path !== 'string' || !path.trim()) throw Error('workflow-check requires explicit input paths')
  const absolute = resolve(path)
  await regularPath(absolute)
  if ((await lstat(absolute)).size > workflowCheckBounds.jsonBytes) throw Error('workflow-check JSON exceeds the 2 MB workflow bound')
  const handle = await open(absolute, 'r')
  let bytes: Buffer
  try {
    const buffer = Buffer.alloc(workflowCheckBounds.jsonBytes + 1)
    let length = 0
    while (length < buffer.length) { const read = await handle.read(buffer, length, buffer.length - length, length); if (!read.bytesRead) break; length += read.bytesRead }
    if (length > workflowCheckBounds.jsonBytes) throw Error('workflow-check JSON exceeds the 2 MB workflow bound')
    bytes = buffer.subarray(0, length)
  } finally { await handle.close() }
  const sha256 = digest(bytes)
  if (expected !== undefined && (!/^[a-f0-9]{64}$/.test(expected) || expected !== sha256)) throw Error('workflow-check input digest differs from expected binding')
  return { value: JSON.parse(bytes.toString('utf8')) as unknown, binding: { path: absolute, sha256 } }
}

function parseEvidence(contract: TaskContract, report: unknown, manifest: unknown): { report: EvidenceReport; artifacts: EvidenceArtifact[] } {
  if (!record(report) || report.schemaVersion !== 1 || report.taskContractId !== contract.id || !Array.isArray(report.claims) || report.narrative !== undefined && typeof report.narrative !== 'string') throw Error('invalid evidence report identity/schema')
  const capabilities = new Map(contract.requiredCapabilities.map(capability => [capability.id, capability])), seen = new Set<string>()
  for (const claim of report.claims) {
    if (!record(claim) || typeof claim.capabilityId !== 'string' || !capabilities.has(claim.capabilityId) || seen.has(claim.capabilityId) || !record(claim.fields)) throw Error('invalid/duplicate/unknown capability in evidence report')
    seen.add(claim.capabilityId)
    for (const [key, field] of Object.entries(claim.fields)) {
      if (!capabilities.get(claim.capabilityId)!.evidenceFields.includes(key)) throw Error('unknown field in evidence report')
      if (!record(field) || !Object.hasOwn(field, 'value') || !Array.isArray(field.evidenceIds) || field.evidenceIds.some(id => typeof id !== 'string')) throw Error('invalid evidence field')
    }
  }
  if (!Array.isArray(manifest) || manifest.length > workflowCheckBounds.artifacts) throw Error('evidence manifest must be an array of at most500 artifacts')
  const ids = new Set<string>()
  for (const item of manifest) {
    if (!record(item) || ['id', 'source', 'provider', 'toolName', 'retrievedAt', 'rawResponsePath', 'rawResponseSha256'].some(key => typeof item[key] !== 'string' || !(item[key] as string).trim()) || ids.has(String(item.id)) || !/^[a-f0-9]{64}$/.test(String(item.rawResponseSha256)) || isAbsolute(String(item.rawResponsePath))) throw Error('invalid/duplicate evidence artifact')
    if (!Number.isFinite(Date.parse(String(item.retrievedAt))) || item.toolVersion !== undefined && (typeof item.toolVersion !== 'string' || !item.toolVersion.trim())) throw Error('invalid artifact retrieval time or tool version')
    ids.add(String(item.id))
  }
  for (const claim of report.claims as EvidenceReport['claims']) for (const field of Object.values(claim.fields)) if (field.evidenceIds.some(id => !ids.has(id))) throw Error('evidence field references an unknown artifact')
  return { report: report as unknown as EvidenceReport, artifacts: manifest as EvidenceArtifact[] }
}

function fieldFeedback(contract: TaskContract, report: EvidenceReport, verification: EvidenceVerification) {
  return contract.requiredCapabilities.flatMap(capability => capability.evidenceFields.map(name => {
    const key = `${capability.id}.${name}`, submitted = report.claims.find(claim => claim.capabilityId === capability.id)?.fields[name]
    const ids = submitted?.evidenceIds ?? []
    const issues = verification.issues.filter(issue => issue.field === undefined || issue.field === key || issue.field === capability.id || ids.includes(issue.field))
    const checked = capability.required && !verification.missingFields.includes(key) && issues.length === 0
    const nextAction = !capability.required ? 'inspect-field' : checked ? 'request-assessment' : issues.some(issue => ['artifact-integrity', 'unacceptable-source', 'missing-tool-version'].includes(issue.code)) ? 'qualify-evidence' : 'inspect-field'
    return { key, required: capability.required, programStatus: !capability.required ? 'not-checked' : checked ? 'passed' : 'failed', semanticStatus: 'not-evaluated', nextAction, issues, reason: checked ? 'Program/source checks passed; relevance, entailment and scientific adequacy still require an explicit assessment.' : !capability.required ? 'Optional field is not covered by required-field verification; no scientific support is inferred.' : 'Inspect these diagnostics and existing evidence. This check cannot know whether usable material already exists or whether only an answer/reference is missing; the host Agent decides the next research action. Suggestions grant no execution authority.' }
  }))
}

/** Host-facing evidence check: no DSH process, model, Profile, review, installation or writes. */
export async function checkWorkflowEvidence(input: WorkflowCheckInput) {
  if (!record(input) || Object.keys(input).some(key => !['contractPath', 'reportPath', 'manifestPath', 'artifactRoot', 'expectedBindings'].includes(key))) throw Error('invalid workflow-check input')
  if (input.expectedBindings !== undefined && (!record(input.expectedBindings) || Object.keys(input.expectedBindings).some(key => !['contractSha256', 'reportSha256', 'manifestSha256'].includes(key)))) throw Error('invalid workflow-check expected bindings')
  if (typeof input.artifactRoot !== 'string' || !input.artifactRoot.trim()) throw Error('workflow-check requires an explicit artifact root')
  const artifactRoot = resolve(input.artifactRoot)
  await regularPath(artifactRoot, true)
  const [contractInput, reportInput, manifestInput] = await Promise.all([
    jsonInput(input.contractPath, input.expectedBindings?.contractSha256),
    jsonInput(input.reportPath, input.expectedBindings?.reportSha256),
    jsonInput(input.manifestPath, input.expectedBindings?.manifestSha256),
  ])
  const contract = validateTaskContract(contractInput.value), parsed = parseEvidence(contract, reportInput.value, manifestInput.value)
  // Match existing workflow per-file/count bounds; do not impose a new aggregate byte quota.
  for (const artifact of parsed.artifacts) {
    const path = resolve(artifactRoot, artifact.rawResponsePath), local = relative(artifactRoot, path)
    if (!local || local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)) throw Error('raw response path escapes the artifact root')
    try {
      await regularPath(path)
      if ((await lstat(path)).size > workflowCheckBounds.artifactBytes) throw Error('raw response exceeds the 32 MB workflow bound')
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  const program = await verifyEvidenceReport(contract, parsed.report, parsed.artifacts, artifactRoot)
  return {
    schemaVersion: 1 as const, kind: 'dsh-workflow-check' as const,
    binding: { contract: contractInput.binding, report: reportInput.binding, manifest: manifestInput.binding, artifactRoot, taskContractId: contract.id },
    overall: program.passed ? 'needs-assessment' as const : 'needs-correction' as const,
    execution: { status: 'not-observed-by-this-command' as const },
    provenance: { input: 'host-supplied' as const, runtimeAttestation: false as const },
    program, semantic: { status: 'not-evaluated' as const },
    fields: fieldFeedback(contract, parsed.report, program),
    sideEffects: { modelRequests: 0, dshProcesses: 0, installations: 0, writes: 0 },
    boundary: 'Checks host-supplied report/manifest structure, source declarations, raw bytes and explicit field constraints only. It does not observe tool execution, assess scientific entailment, initialize a Profile, invoke a Reviewer, or mark the task complete. Suggested actions are feedback for the host Agent, not execution authority or automatic research decisions.',
  }
}
