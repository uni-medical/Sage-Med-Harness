// LOCKED: false
import { parseRuntimeEvidence, type RuntimeEvidenceRecord } from '../install/runtime-evidence.js'
import { formalQaEvidenceIssue, type FormalQaEvidence } from './formal-apply-guard.js'
import { reviewedGeneratedMcpEntry } from '../authoring/generated-mcp-binding.js'

export interface FormalVerificationQa extends FormalQaEvidence {
  status?: string
  observedAt?: string
  sourceRevision?: string
  verificationEvidence?: unknown[]
  plan?: { type?: string; revision?: string; resolvedSource?: string; requestedSource?: string; details?: Record<string, unknown> }
}

/** Installation receipts alone never attest to a Skill's dependencies or business task. */
export function formalRuntimeObservations(qa: FormalVerificationQa, now = new Date(), inventoryEntry?: Record<string, unknown>): RuntimeEvidenceRecord[] {
  if (qa.status !== 'installed') return []
  const generated = inventoryEntry && reviewedGeneratedMcpEntry(inventoryEntry)
  if (String(inventoryEntry?.stable_id).startsWith('entry:scverse/scanpy:generated:paper2agent-scanpy:') && !generated) return []
  if (generated && formalQaEvidenceIssue(qa, { type: 'mcp', repository: generated.scientific_source.repository,
    revision: generated.scientific_source.revision, directory: generated.wrapper_source.directory,
    toolName: String(inventoryEntry!.name), inventoryEntry }) !== undefined) return []
  const revision = generated ? generated.wrapper_source.revision : qa.sourceRevision ?? qa.plan?.revision
  // Skill export plans resolve to the repository root, while the reviewed
  // install identity retains the exact selected directory in requestedSource.
  const requested = qa.plan?.requestedSource
  const source = qa.plan?.type === 'skill' && requested && /^github:[^#]+#[a-f0-9]{40}$/.test(requested)
    ? requested : qa.plan?.resolvedSource
  const gitPin = source?.startsWith('github:') ? /#([a-f0-9]{40})$/.exec(source) : undefined
  if (gitPin && gitPin[1] !== revision) return []
  const details = qa.plan?.details ?? {}
  const digests = [details.integrity, details.sourceIntegrity,
    typeof details.sha256 === 'string' ? `sha256:${details.sha256.replace(/^sha256:/, '')}` : undefined]
  return (qa.verificationEvidence ?? []).flatMap(value => {
    let record: RuntimeEvidenceRecord
    try { record = parseRuntimeEvidence(value) } catch { return [] }
    if (record.outcome !== 'passed' || !['protocol', 'business'].includes(record.level)
      || record.subject.type !== qa.plan?.type || record.subject.revision !== revision
      || generated && record.subject.repository !== 'https://github.com/' + generated.wrapper_source.repository
      || record.subject.installSource !== source || Date.parse(record.checkedAt) > now.getTime()
      || (record.subject.artifactDigest !== undefined && !digests.includes(record.subject.artifactDigest))
      || Date.parse(record.expiresAt) <= now.getTime()
      || (record.level === 'protocol' && (record.subject.type !== 'mcp' || !record.toolNames?.length))) return []
    return [record]
  })
}
