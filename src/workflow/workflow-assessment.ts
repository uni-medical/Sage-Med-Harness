import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { assertWorkflowPath, type DelegationResult } from './workflow-delegation.js'
import { boundWorkflowFile, loadWorkflowArchive, workflowJsonPointer } from './workflow-context.js'

const hash = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
export interface AssessmentFile { path: string; sha256: string }
export interface WorkflowAssessmentBinding {
  statePath: string; stateSha256: string; runId: string; contractSha256: string
  report: AssessmentFile | null; manifest: AssessmentFile | null
}
export interface AssessmentEvidence {
  artifactId: string
  pointer?: string
  range?: { start: number; length: number }
}
export interface AssessmentFinding {
  id: string; code: string; detail: string; severity: 'blocking' | 'warning'
  fields: string[]; evidence: AssessmentEvidence[]
}
export interface WorkflowAssessment {
  schemaVersion: 1; kind: 'dsh-workflow-assessment'
  binding: WorkflowAssessmentBinding
  assessor: { id: string; method: 'external-agent' | 'domain-validator' | 'human' }
  assessedAt: string
  status: 'not-evaluated' | 'partial' | 'passed' | 'failed'
  fieldVerdicts: Array<{ field: string; status: 'supported' | 'unsupported' | 'uncertain' | 'not-evaluated'; reason: string }>
  remainingGoals: Array<{ id: string; detail: string; fields: string[] }>
  findings: AssessmentFinding[]
  dependencies: Array<{ from: string; to: string }>
}
export interface WorkflowAssessmentSummary {
  status: WorkflowAssessment['status']
  answerAssessment: WorkflowAssessment['status']
  execution: { status: 'not-executed' | 'succeeded' | 'failed' | 'unknown' }
  evidenceChecks: { status: 'not-evaluated' | 'passed' | 'partial' | 'failed'; requiredFields: number; verifiedFields: number }
  boundary: 'External assessor claims, not automatic scientific or clinical validation.'
  remainingGoals: WorkflowAssessment['remainingGoals']
  findings: AssessmentFinding[]
  assessedFields: string[]; invalidatedFields: string[]; preservableFields: string[]
  automaticReplay: false; executionAuthorityGranted: false; budgetAuthorityGranted: false
}

function keys(value: Record<string, unknown>, allowed: string[], label: string): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw Error(`unknown ${label} field`)
}
function text(value: unknown, label: string, max = 4000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw Error(`invalid ${label}`)
  return value
}
function array(value: unknown, label: string, max = 1000): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw Error(`invalid ${label}`)
  return value
}
function enumeration<const T extends readonly string[]>(value: unknown, allowed: T, label: string): T[number] {
  if (typeof value !== 'string' || !allowed.includes(value)) throw Error(`invalid ${label}`)
  return value as T[number]
}
function strings(value: unknown, label: string, allowed: Set<string>): string[] {
  const values = array(value, label).map(item => text(item, label, 500))
  if (new Set(values).size !== values.length || values.some(item => !allowed.has(item))) throw Error(`unknown or duplicate ${label}`)
  return values
}

async function archiveBinding(statePath: string): Promise<{ archive: Awaited<ReturnType<typeof loadWorkflowArchive>>; binding: WorkflowAssessmentBinding }> {
  const archive = await loadWorkflowArchive(statePath), root = archive.result.artifactRoot
  const file = async (path: string | undefined): Promise<AssessmentFile | null> => {
    if (!path) return null
    const local = relative(root, path), bytes = await boundWorkflowFile(root, local)
    return { path: local, sha256: hash(bytes) }
  }
  const contract = await boundWorkflowFile(root, 'contract.json')
  return { archive, binding: { statePath: resolve(statePath), stateSha256: archive.stateSha256, runId: archive.result.runId, contractSha256: hash(contract), report: await file(archive.result.reportPath), manifest: await file(archive.result.manifestPath) } }
}

/** Returns only hash-bound subject identity. It does not assess scientific quality. */
export async function createWorkflowAssessmentBinding(statePath: string): Promise<WorkflowAssessmentBinding> {
  return (await archiveBinding(statePath)).binding
}

/** Explicit dependency closure; catalog uses/requires relations are never execution dependencies. */
export function assessmentInvalidatedFields(assessment: WorkflowAssessment): string[] {
  const verdicts = new Map(assessment.fieldVerdicts.map(item => [item.field, item.status]))
  const invalid = new Set(assessment.fieldVerdicts.filter(item => item.status !== 'supported').map(item => item.field))
  // An explicit prerequisite needs its own supported verdict. Silence and an
  // unevaluated prerequisite cannot validate a dependent scientific conclusion.
  for (const edge of assessment.dependencies) if (verdicts.get(edge.from) !== 'supported') invalid.add(edge.from)
  for (const finding of assessment.findings) if (finding.severity === 'blocking') for (const field of finding.fields) invalid.add(field)
  let changed = true
  while (changed) {
    changed = false
    for (const edge of assessment.dependencies) if (invalid.has(edge.from) && !invalid.has(edge.to)) { invalid.add(edge.to); changed = true }
  }
  return [...invalid].sort()
}

export function workflowAssessmentSummary(assessment?: WorkflowAssessment, subject?: Pick<DelegationResult, 'outcome' | 'execution' | 'verification'>): WorkflowAssessmentSummary {
  const invalidatedFields = assessment ? assessmentInvalidatedFields(assessment) : [], invalid = new Set(invalidatedFields)
  const inconsistentPass = assessment?.status === 'passed' && (invalid.size > 0 || assessment.remainingGoals.length > 0 || assessment.findings.some(item => item.severity === 'blocking') || !!subject && (subject.outcome !== 'complete' || !subject.verification?.passed))
  const status = inconsistentPass ? 'partial' : assessment?.status ?? 'not-evaluated'
  return {
    status, answerAssessment: status, boundary: 'External assessor claims, not automatic scientific or clinical validation.',
    execution: { status: !subject?.execution ? 'not-executed' : subject.execution.exitCode === 0 ? 'succeeded' : subject.outcome === 'blocked' ? 'unknown' : 'failed' },
    evidenceChecks: { status: !subject?.verification ? 'not-evaluated' : subject.verification.passed ? 'passed' : subject.verification.verifiedFields ? 'partial' : 'failed', requiredFields: subject?.verification?.requiredFields ?? 0, verifiedFields: subject?.verification?.verifiedFields ?? 0 },
    remainingGoals: structuredClone(assessment?.remainingGoals ?? []), findings: structuredClone(assessment?.findings ?? []),
    assessedFields: assessment?.fieldVerdicts.filter(item => item.status !== 'not-evaluated').map(item => item.field) ?? [],
    invalidatedFields, preservableFields: assessment?.fieldVerdicts.filter(item => item.status === 'supported' && !invalid.has(item.field)).map(item => item.field) ?? [],
    automaticReplay: false, executionAuthorityGranted: false, budgetAuthorityGranted: false,
  }
}

/** Validates identity and cited bytes; an external assessor's verdict is not itself ground truth. */
export async function validateWorkflowAssessment(input: unknown, statePath: string): Promise<WorkflowAssessment> {
  if (!object(input)) throw Error('assessment must be an object')
  if (Buffer.byteLength(JSON.stringify(input), 'utf8') > 2_000_000) throw Error('assessment exceeds size bound')
  keys(input, ['schemaVersion', 'kind', 'binding', 'assessor', 'assessedAt', 'status', 'fieldVerdicts', 'remainingGoals', 'findings', 'dependencies'], 'assessment')
  if (input.schemaVersion !== 1 || input.kind !== 'dsh-workflow-assessment') throw Error('unsupported assessment schema')
  const { archive, binding } = await archiveBinding(statePath)
  if (!isDeepStrictEqual(input.binding, binding)) throw Error('assessment subject identity or digest changed')
  const known = new Set(archive.context.fields.map(item => item.key))
  const contract = JSON.parse((await boundWorkflowFile(archive.result.artifactRoot, 'contract.json')).toString('utf8')) as { requiredCapabilities: Array<{ id: string; required: boolean; evidenceFields: string[] }> }
  const requiredFields = contract.requiredCapabilities.filter(item => item.required).flatMap(item => item.evidenceFields.map(field => `${item.id}.${field}`))
  if (known.size !== archive.context.fields.length) throw Error('ambiguous contract field keys')
  if (!object(input.assessor)) throw Error('invalid assessor')
  keys(input.assessor, ['id', 'method'], 'assessor')
  const assessorId = text(input.assessor.id, 'assessor id', 500)
  const assessorMethod = enumeration(input.assessor.method, ['external-agent', 'domain-validator', 'human'], 'assessor method')
  const assessedAt = text(input.assessedAt, 'assessment time', 50)
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(assessedAt) || !Number.isFinite(Date.parse(assessedAt))) throw Error('invalid assessment time')
  const status = enumeration(input.status, ['not-evaluated', 'partial', 'passed', 'failed'], 'assessment status')
  const verdicts = array(input.fieldVerdicts, 'field verdicts').map(value => {
    if (!object(value)) throw Error('invalid field verdict')
    keys(value, ['field', 'status', 'reason'], 'field verdict')
    const field = text(value.field, 'verdict field', 500)
    if (!known.has(field)) throw Error('unknown field')
    const verdictStatus = enumeration(value.status, ['supported', 'unsupported', 'uncertain', 'not-evaluated'], 'verdict status')
    if (verdictStatus === 'supported' && !archive.context.fields.find(item => item.key === field)?.preservable) throw Error('supported assessment cannot override failed field/provenance checks')
    return { field, status: verdictStatus, reason: text(value.reason, 'verdict reason') }
  })
  if (new Set(verdicts.map(item => item.field)).size !== verdicts.length) throw Error('duplicate assessment field verdict')
  const remainingGoals = array(input.remainingGoals, 'remaining goals', 200).map(value => {
    if (!object(value)) throw Error('invalid remaining goal')
    keys(value, ['id', 'detail', 'fields'], 'remaining goal')
    return { id: text(value.id, 'goal id', 500), detail: text(value.detail, 'goal detail'), fields: strings(value.fields, 'goal fields', known) }
  })
  if (new Set(remainingGoals.map(item => item.id)).size !== remainingGoals.length) throw Error('duplicate goal id')
  const findings: AssessmentFinding[] = []
  for (const value of array(input.findings, 'findings', 500)) {
    if (!object(value)) throw Error('invalid finding')
    keys(value, ['id', 'code', 'detail', 'severity', 'fields', 'evidence'], 'finding')
    const severity = enumeration(value.severity, ['blocking', 'warning'], 'finding severity')
    const evidence: AssessmentEvidence[] = []
    for (const ref of array(value.evidence, 'finding evidence', 50)) {
      if (!object(ref)) throw Error('invalid finding evidence')
      keys(ref, ['artifactId', 'pointer', 'range'], 'finding evidence')
      const artifactId = text(ref.artifactId, 'artifact id', 500), artifact = archive.context.artifacts.find(item => item.id === artifactId)
      if (!artifact) throw Error('unknown assessment artifact')
      if ((ref.pointer === undefined) === (ref.range === undefined)) throw Error('finding evidence requires exactly one pointer or byte range')
      const bytes = await boundWorkflowFile(archive.result.artifactRoot, artifact.rawResponsePath, artifact.rawResponseSha256)
      if (ref.pointer !== undefined) {
        if (typeof ref.pointer !== 'string') throw Error('invalid finding pointer')
        let raw: unknown; try { raw = JSON.parse(bytes.toString('utf8')) } catch { throw Error('finding pointer requires original JSON response; use a byte range for text') }
        if (object(raw) && 'name' in raw && 'callId' in raw && !/^\/(value|content)(\/|$)/.test(ref.pointer)) throw Error('request arguments and execution metadata are not source evidence')
        const selected = workflowJsonPointer(raw, ref.pointer)
        if (Buffer.byteLength(JSON.stringify(selected), 'utf8') > 24000) throw Error('finding source value exceeds bound; select a narrower pointer')
        evidence.push({ artifactId, pointer: ref.pointer })
      } else {
        if (!object(ref.range)) throw Error('invalid finding byte range')
        keys(ref.range, ['start', 'length'], 'finding byte range')
        const start = ref.range.start, length = ref.range.length
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || Number(start) < 0 || Number(length) < 1 || Number(length) > 24000 || Number(start) + Number(length) > bytes.length) throw Error('finding byte range exceeds original response')
        let raw: unknown; try { raw = JSON.parse(bytes.toString('utf8')) } catch { raw = null }
        if (object(raw) && 'name' in raw && 'callId' in raw) throw Error('native response envelopes require a returned-value pointer, not raw metadata ranges')
        evidence.push({ artifactId, range: { start: Number(start), length: Number(length) } })
      }
    }
    findings.push({ id: text(value.id, 'finding id', 500), code: text(value.code, 'finding code', 500), detail: text(value.detail, 'finding detail'), severity, fields: strings(value.fields, 'finding fields', known), evidence })
  }
  if (new Set(findings.map(item => item.id)).size !== findings.length) throw Error('duplicate finding id')
  const dependencies = array(input.dependencies, 'dependencies', 2000).map(value => {
    if (!object(value)) throw Error('invalid assessment dependency')
    keys(value, ['from', 'to'], 'dependency')
    const from = text(value.from, 'dependency source', 500), to = text(value.to, 'dependency target', 500)
    if (!known.has(from) || !known.has(to) || from === to) throw Error('unknown or self dependency')
    return { from, to }
  })
  if (new Set(dependencies.map(item => JSON.stringify(item))).size !== dependencies.length) throw Error('duplicate dependency')
  const visiting = new Set<string>(), visited = new Set<string>()
  const visit = (field: string): void => { if (visiting.has(field)) throw Error('cyclic assessment dependencies'); if (visited.has(field)) return; visiting.add(field); for (const edge of dependencies.filter(item => item.from === field)) visit(edge.to); visiting.delete(field); visited.add(field) }
  for (const field of known) visit(field)
  if (status === 'not-evaluated' && (verdicts.length || findings.length)) throw Error('not-evaluated assessment cannot assert field verdicts or findings')
  const assessment: WorkflowAssessment = { schemaVersion: 1, kind: 'dsh-workflow-assessment', binding, assessor: { id: assessorId, method: assessorMethod }, assessedAt, status, fieldVerdicts: verdicts, remainingGoals, findings, dependencies }
  if (status === 'passed' && (!binding.report || !binding.manifest || archive.result.outcome !== 'complete' || !archive.result.verification?.passed || remainingGoals.length || findings.some(item => item.severity === 'blocking') || requiredFields.some(field => !verdicts.some(item => item.field === field && item.status === 'supported')) || verdicts.some(item => item.status !== 'supported') || assessmentInvalidatedFields(assessment).length > 0)) throw Error('passed assessment requires complete execution/provenance, all required fields and explicit prerequisites supported, and no unresolved goal or blocking finding')
  return assessment
}

export async function readWorkflowAssessment(statePath: string, ref?: AssessmentFile): Promise<{ assessment?: WorkflowAssessment; summary: WorkflowAssessmentSummary; assessmentRef?: AssessmentFile }> {
  if (!ref) { const archive = await loadWorkflowArchive(statePath); return { summary: workflowAssessmentSummary(undefined, archive.result) } }
  await assertWorkflowPath(ref.path)
  if (!/^[a-f0-9]{64}$/.test(ref.sha256) || (await lstat(ref.path)).size > 2_000_000) throw Error('invalid assessment file reference')
  const bytes = await readFile(ref.path)
  if (hash(bytes) !== ref.sha256) throw Error('assessment file digest changed')
  const assessment = await validateWorkflowAssessment(JSON.parse(bytes.toString('utf8')), statePath)
  const archive = await loadWorkflowArchive(statePath)
  return { assessment, summary: workflowAssessmentSummary(assessment, archive.result), assessmentRef: { path: resolve(ref.path), sha256: ref.sha256 } }
}

/** Writes only a new derived directory outside the immutable subject run. */
export async function writeWorkflowAssessment(statePath: string, input: unknown, outDirectory: string): Promise<{ assessment: WorkflowAssessment; summary: WorkflowAssessmentSummary; assessmentRef: AssessmentFile }> {
  const assessment = await validateWorkflowAssessment(input, statePath), root = dirname(resolve(statePath)), target = resolve(outDirectory), local = relative(root, target)
  if (!local || (!local.startsWith(`..${sep}`) && local !== '..' && !isAbsolute(local))) throw Error('assessment output must be outside subject run')
  await assertWorkflowPath(dirname(target), true)
  await mkdir(target, { mode: 0o700 })
  const archive = await loadWorkflowArchive(statePath)
  const bytes = JSON.stringify(assessment, null, 2), path = join(target, 'assessment.json'), summary = workflowAssessmentSummary(assessment, archive.result)
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
  await writeFile(join(target, 'feedback.json'), JSON.stringify(summary, null, 2), { flag: 'wx', mode: 0o600 })
  return { assessment, summary, assessmentRef: { path, sha256: hash(bytes) } }
}
