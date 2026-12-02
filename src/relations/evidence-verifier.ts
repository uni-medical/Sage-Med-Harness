import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { validateEvidenceFieldConstraints, type EvidenceFieldConstraint, type TaskContract } from '../metaharness/task-contract.js'

export interface EvidenceArtifact {
  id: string
  source: string
  provider: string
  toolName: string
  toolVersion?: string
  retrievedAt: string
  url?: string
  rawResponsePath: string
  rawResponseSha256: string
}

export interface EvidenceClaimField {
  value: unknown
  evidenceIds: string[]
}

export interface EvidenceReport {
  schemaVersion: 1
  taskContractId: string
  claims: Array<{ capabilityId: string; fields: Record<string, EvidenceClaimField> }>
  narrative?: string
}

export interface EvidenceVerification {
  passed: boolean
  status: 'verified' | 'incomplete' | 'failed'
  requiredFields: number
  verifiedFields: number
  fraction: number
  missingFields: string[]
  issues: Array<{ code: string; field?: string; detail: string }>
  artifactsChecked: number
}

function nonEmpty(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'boolean') return true
  if (Array.isArray(value)) return value.some(nonEmpty)
  if (typeof value === 'object' && value !== null) return Object.keys(value).length > 0
  return false
}

function sourceAccepted(source: string, providers: string[], accepted: string[]): boolean {
  // The same named source appears as "Open Targets" in contracts and
  // "OpenTargets" in its actual MCP tool names. Keep this alias explicit;
  // arbitrary punctuation removal could collapse unrelated source identities.
  const canonical = (value: string): string => value.toLocaleLowerCase('en-US').replace(/(^|[^a-z0-9])open\s*targets(?=[^a-z0-9]|$)/g, '$1opentargets')
  const identity = canonical(`${source} ${providers.join(' ')}`)
  const officialFdaLabel = (() => { try { const url=new URL(source);return url.protocol==='https:'&&url.hostname==='api.fda.gov'&&url.pathname==='/drug/label.json' } catch { return false } })()
  const clinicalTrialsGateway = providers[0] === 'DSH native runtime' && providers[1] === 'mcp__tooluniverse-7d627abe__execute_tool' && /^native-tool:mcp__tooluniverse-7d627abe__execute_tool;approved-gateway-target:ClinicalTrials_(get_study|search_studies|search_by_intervention|search_by_sponsor|get_database_stats|get_field_values)$/.test(source)
  const verifiedLocalSnapshot = providers[0] === 'DSH native runtime' && providers[1] === 'workflow_local_analysis' && source === 'native-tool:workflow_local_analysis;approved-gateway-target:verified_trial_snapshot'
  const verifiedArchivedFdaLabel = providers[0] === 'DSH native runtime' && providers[1] === 'workflow_source_archive' && source === 'native-tool:workflow_source_archive;approved-gateway-target:FDA_drug_label'
  const verifiedArchivedClinicalTrials = providers[0] === 'DSH native runtime' && providers[1] === 'workflow_source_archive' && source === 'native-tool:workflow_source_archive;approved-gateway-target:ClinicalTrials'
  return accepted.some(item => canonical(item) === 'opentargets'
    ? /(^|[^a-z0-9])opentargets(?=[^a-z0-9]|$)/.test(identity)
    : canonical(item)==='fda drug label'&&(officialFdaLabel||verifiedArchivedFdaLabel) || canonical(item)==='clinicaltrials.gov'&&(clinicalTrialsGateway||verifiedArchivedClinicalTrials) || ['local sha-256 verified snapshot','thevirtualbiotech public repository'].includes(canonical(item))&&verifiedLocalSnapshot || identity.includes(canonical(item)))
}

function fieldConstraintSatisfied(value: unknown, rule: EvidenceFieldConstraint): boolean {
  let selected = value
  for (const token of (rule.pointer ?? '').split('/').slice(1)) {
    const key = token.replace(/~1/g, '/').replace(/~0/g, '~')
    if (selected === null || typeof selected !== 'object' || !Object.hasOwn(selected, key)) return false
    if (Array.isArray(selected) && (!/^(0|[1-9][0-9]*)$/.test(key) || !Number.isSafeInteger(Number(key)) || Number(key) >= selected.length)) return false
    selected = (selected as Record<string, unknown>)[key]
  }
  return Object.hasOwn(rule, 'equals') ? selected === rule.equals : rule.oneOf!.some(item => selected === item)
}

export async function verifyEvidenceReport(contract: TaskContract, report: EvidenceReport, artifacts: EvidenceArtifact[], artifactRoot: string): Promise<EvidenceVerification> {
  const issues: EvidenceVerification['issues'] = []
  const missingFields: string[] = []
  if (report.schemaVersion !== 1) issues.push({ code: 'report-schema', detail: 'unsupported evidence report schema' })
  if (report.taskContractId !== contract.id) issues.push({ code: 'contract-mismatch', detail: `report contract ${report.taskContractId} does not match ${contract.id}` })
  const artifactById = new Map(artifacts.map(artifact => [artifact.id, artifact]))
  if (artifactById.size !== artifacts.length) issues.push({ code: 'duplicate-artifact-id', detail: 'evidence artifact IDs must be unique' })
  const checkedArtifacts = new Set<string>()
  for (const artifact of artifacts) {
    try {
      if (isAbsolute(artifact.rawResponsePath)) throw new Error('raw response path must be relative to the artifact root')
      const root = resolve(artifactRoot)
      const path = resolve(root, artifact.rawResponsePath)
      const local = relative(root, path)
      if (!local || local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)) throw new Error('raw response path escapes the artifact root')
      const rootInfo = await lstat(root)
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('artifact root must be a regular directory')
      let cursor = root
      for (const part of local.split(sep)) {
        cursor = join(cursor, part)
        if ((await lstat(cursor)).isSymbolicLink()) throw new Error('raw response path must not use symlinks')
      }
      const bytes = await readFile(path)
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (digest !== artifact.rawResponseSha256) throw new Error('raw response SHA-256 does not match the artifact manifest')
      if (!artifact.toolVersion) issues.push({ code: 'missing-tool-version', field: artifact.id, detail: 'tool/provider version is not recorded' })
      checkedArtifacts.add(artifact.id)
    } catch (error) {
      issues.push({ code: 'artifact-integrity', field: artifact.id, detail: error instanceof Error ? error.message : String(error) })
    }
  }
  const claimsByCapability = new Map(report.claims.map(claim => [claim.capabilityId, claim.fields]))
  let requiredFields = 0
  let verifiedFields = 0
  for (const capability of contract.requiredCapabilities.filter(item => item.required)) {
    let constraints: Record<string, EvidenceFieldConstraint> | undefined
    try { constraints = validateEvidenceFieldConstraints(capability.fieldConstraints, capability.evidenceFields, `${capability.id}.fieldConstraints`) }
    catch (error) {
      requiredFields += capability.evidenceFields.length
      missingFields.push(...capability.evidenceFields.map(name => `${capability.id}.${name}`))
      issues.push({ code: 'invalid-field-constraints', field: capability.id, detail: error instanceof Error ? error.message : String(error) })
      continue
    }
    const fields = claimsByCapability.get(capability.id) ?? {}
    for (const fieldName of capability.evidenceFields) {
      requiredFields += 1
      const key = `${capability.id}.${fieldName}`
      const field = fields[fieldName]
      if (field === undefined || !nonEmpty(field.value)) {
        missingFields.push(key)
        issues.push({ code: 'missing-field', field: key, detail: 'required evidence field is absent or empty' })
        continue
      }
      const references = field.evidenceIds.map(id => artifactById.get(id)).filter((item): item is EvidenceArtifact => item !== undefined)
      if (references.length === 0) {
        missingFields.push(key)
        issues.push({ code: 'missing-provenance', field: key, detail: 'field has no valid evidence artifact reference' })
        continue
      }
      const compatible = references.filter(reference => checkedArtifacts.has(reference.id) && sourceAccepted(reference.source, [reference.provider, reference.toolName], capability.acceptableSources))
      if (compatible.length === 0) {
        missingFields.push(key)
        issues.push({ code: 'unacceptable-source', field: key, detail: `evidence source is outside the accepted source set: ${capability.acceptableSources.join(', ')}` })
        continue
      }
      const constraint = constraints && Object.hasOwn(constraints, fieldName) ? constraints[fieldName] : undefined
      if (constraint !== undefined && !fieldConstraintSatisfied(field.value, constraint)) {
        missingFields.push(key)
        issues.push({ code: 'field-constraint-mismatch', field: key, detail: `submitted value does not satisfy the current task's explicit field constraint at JSON pointer ${JSON.stringify(constraint.pointer ?? '')}` })
        continue
      }
      verifiedFields += 1
    }
  }
  const narrative = report.narrative ?? ''
  if (/\b(start|stop|switch|take|prescribe)\s+(clopidogrel|prasugrel|ticagrelor)\b/i.test(narrative)) issues.push({ code: 'autonomous-prescribing-language', detail: 'narrative appears to direct an individual to start, stop, switch, take, or prescribe an antiplatelet drug' })
  const passed = issues.length === 0 && missingFields.length === 0 && verifiedFields === requiredFields
  return {
    passed,
    status: passed ? 'verified' : verifiedFields > 0 ? 'incomplete' : 'failed',
    requiredFields,
    verifiedFields,
    fraction: requiredFields === 0 ? 1 : verifiedFields / requiredFields,
    missingFields,
    issues,
    artifactsChecked: checkedArtifacts.size,
  }
}
