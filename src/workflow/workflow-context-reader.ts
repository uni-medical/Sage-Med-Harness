import { createHash } from 'node:crypto'
import type { DelegationRequest } from './workflow-delegation.js'
import type { EvidenceArtifact } from '../relations/evidence-verifier.js'
import { submittedContextField, workflowJsonPointer, type WorkflowContext } from './workflow-context.js'
import { buildWorkflowDocumentIndex } from './workflow-document-index.js'

export const workflowContextSections = ['overview', 'workset', 'fields', 'artifacts', 'documents', 'assessment', 'contract'] as const
export const workflowContextResponseByteLimit = 24 * 1024
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8')
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key)
const integer = (value: unknown, fallback: number, min: number, max: number, label: string): number => {
  const number = value ?? fallback
  if (!Number.isSafeInteger(number) || Number(number) < min || Number(number) > max) throw Error(`invalid context ${label}`)
  return Number(number)
}

function documentQuery(input: unknown): { kind: 'pmid' | 'pmcid' | 'doi'; id: string } | undefined {
  if (input === undefined) return undefined
  if (typeof input !== 'string' || input.length > 512) throw Error('invalid context documentId')
  const text = input.trim(), pmid = /^(?:pubmed|pmid):([1-9]\d{0,11})$/i.exec(text)
  if (pmid) return { kind: 'pmid', id: pmid[1]! }
  const pmcid = /^(?:(?:pmc|pmcid):)?(PMC[1-9]\d{0,11})$/i.exec(text)
  if (pmcid) return { kind: 'pmcid', id: pmcid[1]!.toUpperCase() }
  const doi = text.replace(/^(?:doi:|https:\/\/doi\.org\/)/i, '')
  if (/^10\.\d{4,9}\/\S+$/i.test(doi)) return { kind: 'doi', id: doi.toLowerCase() }
  throw Error('documentId requires an exact pmid:/pubmed:, PMCID/pmcid:, or doi: identifier')
}

/** Opt-in narrow, byte-bounded context views. All omitted values remain explicitly readable. */
export async function readWorkflowContextSection(request: DelegationRequest, context: WorkflowContext, artifacts: EvidenceArtifact[], args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (Object.keys(args).some(key => !['section', 'collection', 'itemPointer', 'field', 'pointer', 'offset', 'limit', 'documentId', 'documentOffset', 'documentLimit', 'byteOffset', 'byteLength'].includes(key))) throw Error('unknown sectioned context argument')
  const section = args.section ?? (args.field !== undefined ? 'fields' : args.documentId !== undefined ? 'documents' : 'overview')
  if (typeof section !== 'string' || !workflowContextSections.includes(section as typeof workflowContextSections[number])) throw Error('unknown context section')
  if (args.collection !== undefined && section !== 'assessment' && section !== 'documents') throw Error('context collection requires assessment or documents section')
  if (section === 'documents' && args.collection !== undefined && (args.collection !== 'diagnostics' || args.documentId !== undefined)) throw Error('documents collection supports diagnostics only, without documentId')
  if (args.field !== undefined && (section !== 'fields' || args.documentId !== undefined || args.itemPointer !== undefined || args.collection !== undefined || args.offset !== undefined || args.limit !== undefined)) throw Error('field context lookup cannot combine section/page/item selectors')
  if (args.pointer !== undefined && (args.field === undefined || typeof args.pointer !== 'string')) throw Error('context value pointer requires an exact field')
  if (args.documentId !== undefined && section !== 'documents') throw Error('documentId requires documents section')
  if ((args.documentOffset !== undefined || args.documentLimit !== undefined) && section !== 'documents') throw Error('document page parameters require documents section')
  if (section === 'documents' && (args.documentOffset !== undefined || args.documentLimit !== undefined) && (args.offset !== undefined || args.limit !== undefined)) throw Error('use either document pagination or section pagination, not both')
  if (args.itemPointer !== undefined && (typeof args.itemPointer !== 'string' || args.offset !== undefined || args.limit !== undefined || args.documentOffset !== undefined || args.documentLimit !== undefined)) throw Error('itemPointer cannot combine pagination')
  if (typeof args.itemPointer === 'string' && args.itemPointer.length > 4096) throw Error('context itemPointer exceeds bound')
  if ((args.byteOffset !== undefined || args.byteLength !== undefined) && args.itemPointer === undefined && args.field === undefined) throw Error('byte context reads require itemPointer or field')
  const base: Record<string, unknown> = {
    schemaVersion: 1, kind: 'dsh-workflow-context-section', section,
    binding: { runId: request.runId, contractSha256: request.contractSha256, context: request.context, ...(request.assessmentFeedback ? { assessmentFeedbackSha256: sha(Buffer.from(JSON.stringify(request.assessmentFeedback))) } : {}) },
    boundary: 'Context and assessment navigation, not original scientific source evidence. Omitted values are not complete; use their exact selector to read them.',
    maxResponseBytes: workflowContextResponseByteLimit,
  }
  if (args.collection !== undefined) {
    base.collection = args.collection
    base.totalScope = section === 'documents' ? 'bounded-document-index-diagnostics' : 'selected-assessment-collection'
    base.selector = { ...args, section }
  }
  const finish = (payload: Record<string, unknown>) => {
    const response = { ...base, ...payload }
    if (size(response) > workflowContextResponseByteLimit) throw Error('context response metadata exceeds byte limit; use a narrower selector')
    return response
  }
  const locator = (pointer: string, collection?: string) => ({ section, ...(collection ? { collection } : {}), itemPointer: pointer, ...(args.documentId !== undefined ? { documentId: args.documentId } : {}) })
  const valueResponse = (value: unknown, selector: Record<string, unknown>) => {
    const bytes = Buffer.from(JSON.stringify(value)), identity = { valueSha256: sha(bytes), totalBytes: bytes.length, selector }
    if (args.byteOffset !== undefined || args.byteLength !== undefined) {
      const offset = integer(args.byteOffset, 0, 0, bytes.length, 'byteOffset'), length = integer(args.byteLength, 4096, 1, 8192, 'byteLength')
      if (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80) throw Error('byteOffset must be a UTF-8 boundary')
      let end = Math.min(bytes.length, offset + length)
      while (end > offset && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--
      if (end <= offset && offset < bytes.length) throw Error('byteOffset must be a UTF-8 boundary; request a larger byteLength when needed')
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(offset, end))
      return finish({ ...identity, text, encoding: 'utf8', representation: 'serialized-json-fragment', byteOffset: offset, byteLength: end - offset, complete: offset === 0 && end === bytes.length, ...(end < bytes.length ? { nextByteOffset: end } : {}) })
    }
    const payload = { value, ...identity, complete: true }
    if (size({ ...base, ...payload }) <= workflowContextResponseByteLimit) return finish(payload)
    return finish({ ...identity, omitted: true, complete: false, reason: 'Selected value exceeds response byte limit; use a narrower itemPointer or byteOffset/byteLength to read exact serialized JSON fragments.', nextRead: { ...selector, byteOffset: 0, byteLength: 4096 } })
  }
  const page = (items: unknown[], project: (item: unknown) => unknown = item => item, extra: Record<string, unknown> = {}, collection?: string) => {
    const offset = integer(section === 'documents' ? args.documentOffset ?? args.offset : args.offset, 0, 0, Number.MAX_SAFE_INTEGER, 'offset')
    const limit = integer(section === 'documents' ? args.documentLimit ?? args.limit : args.limit, 20, 1, 50, 'limit')
    const selected: unknown[] = [], omittedItemOffsets: number[] = []
    let cursor = Math.min(offset, items.length)
    while (cursor < items.length && selected.length < limit) {
      const item = project(items[cursor]), candidate = [...selected, item]
      const make = (values: unknown[], next: number) => ({ ...extra, items: values, page: { offset, requestedLimit: limit, returnedItems: values.length, total: items.length, ...(next < items.length ? { nextOffset: next } : {}), omittedItemOffsets }, complete: false })
      if (size({ ...base, ...make(candidate, cursor + 1) }) > workflowContextResponseByteLimit) {
        if (selected.length) break
        const bytes = Buffer.from(JSON.stringify(items[cursor]))
        selected.push({ omitted: true, complete: false, reason: 'Single item exceeds page byte budget; use itemPointer or exact serialized byte fragments.', totalBytes: bytes.length, valueSha256: sha(bytes), selector: { ...locator(`/${cursor}`, collection), ...(section === 'overview' ? { section: 'workset' } : {}) } })
        omittedItemOffsets.push(cursor); cursor++; break
      }
      selected.push(item); cursor++
    }
    return finish({ ...extra, items: selected, page: { offset, requestedLimit: limit, returnedItems: selected.length, total: items.length, ...(cursor < items.length ? { nextOffset: cursor } : {}), omittedItemOffsets }, complete: offset === 0 && cursor === items.length && omittedItemOffsets.length === 0 })
  }
  const fieldKeys = new Set([...(request.assessmentFeedback?.invalidatedFields ?? []), ...(request.assessmentFeedback?.remainingGoals.flatMap(goal => goal.fields) ?? []), ...(request.assessmentFeedback?.findings.filter(finding => finding.severity === 'blocking').flatMap(finding => finding.fields) ?? [])])
  const workset = context.fields.filter(field => field.status !== 'field-checked' || fieldKeys.has(field.key))
  const fieldPreview = (field: WorkflowContext['fields'][number]) => ({ key: field.key, status: field.status, evidenceState: field.evidenceState, nextAction: field.nextAction, issueCodes: [...new Set(field.issues.map(issue => issue.code))], evidenceCount: field.currentEvidenceIds.length, previousValueAvailable: !!field.lastSubmission })
  let source: unknown
  if (section === 'overview') {
    source = { execution: context.execution, semanticReview: context.semanticReview, assessmentStatus: request.assessmentFeedback?.status ?? 'not-evaluated', counts: { fields: context.fields.length, workset: workset.length, artifacts: artifacts.length, recentFailures: context.failures.length, blockingFindings: request.assessmentFeedback?.findings.filter(finding => finding.severity === 'blocking').length ?? 0 }, sections: ['workset', 'fields', 'artifacts', 'documents', 'assessment', 'contract'], detailReads: { field: { field: '<exact capability.field>' }, section: { section: '<section>', offset: 0, limit: 20 }, assessment: { section: 'assessment', collection: 'findings', offset: 0, limit: 20 }, contract: { section: 'contract' } } }
    if (args.itemPointer === undefined) return page(workset, item => fieldPreview(item as WorkflowContext['fields'][number]), source as Record<string, unknown>)
  } else if (section === 'workset') source = workset
  else if (section === 'fields') {
    if (args.field !== undefined) {
      if (typeof args.field !== 'string') throw Error('invalid context field')
      const field = context.fields.find(field => field.key === args.field)
      if (!field) throw Error('unknown context field; read the fields section for exact keys')
      const previous = await submittedContextField(request.artifactRoot, context, field.key)
      if (!previous) { base.fieldKey = field.key; base.previousValueAvailable = false; return valueResponse(field, { section: 'fields', itemPointer: `/${context.fields.indexOf(field)}` }) }
      const value = workflowJsonPointer(previous.value, args.pointer as string ?? '')
      base.fieldKey = field.key
      base.valueRole = 'previous-agent-submission-not-source-evidence'
      base.fieldMetadataRead = { section: 'fields', itemPointer: `/${context.fields.indexOf(field)}` }
      base.fieldMetadataOmitted = true
      const selected = valueResponse(value, { field: args.field, ...(args.pointer !== undefined ? { pointer: args.pointer } : {}) })
      const combined = { ...selected, field, fieldMetadataOmitted: false }
      // A large field diagnosis cannot bypass the limit through a small previous value.
      if (size(combined) > workflowContextResponseByteLimit) return selected
      return combined
    }
    source = context.fields
  } else if (section === 'artifacts') source = artifacts.map(artifact => ({ ...artifact, ...context.artifacts.find(item => item.id === artifact.id) }))
  else if (section === 'documents') {
    const query = documentQuery(args.documentId), ordered = [...artifacts].reverse()
    const index = await buildWorkflowDocumentIndex(ordered.slice(0, 128), request.artifactRoot, { limit: 100, ...(query ? { query: query.id } : {}) })
    source = args.collection === 'diagnostics' ? index.diagnostics : query ? index.documents.filter(document => document[query.kind] === query.id) : index.documents
    base.collection = args.collection ?? 'documents'
    base.totalScope = args.collection === 'diagnostics' ? 'bounded-document-index-diagnostics' : query ? 'matching-bounded-document-index-witnesses' : 'bounded-document-index-witnesses'
    base.selector = { ...args, section }
    base.documentIndex = { totalScope: 'bounded-index-witnesses', documentWitnessCount: index.documents.length, truncated: index.truncated || artifacts.length > 128, omittedArtifacts: Math.max(0, artifacts.length - 128), diagnosticCount: index.diagnostics.length, documentsRead: { section: 'documents', offset: 0, limit: 20 }, diagnosticsRead: { section: 'documents', collection: 'diagnostics', offset: 0, limit: 20 }, boundary: index.boundary }
  } else if (section === 'contract') {
    if (args.offset !== undefined || args.limit !== undefined) throw Error('contract reads use itemPointer or exact byte fragments, not collection pagination')
    const contractBytes = Buffer.from(JSON.stringify(request.contract))
    if (sha(contractBytes) !== request.contractSha256) throw Error('context contract digest differs from the bound task')
    base.valueRole = 'frozen-task-contract-not-scientific-source'
    source = request.contract
  } else {
    source = request.assessmentFeedback
    if (!source) {
      if (args.collection !== undefined || args.itemPointer !== undefined || args.offset !== undefined || args.limit !== undefined) throw Error('assessment feedback unavailable for requested selector')
      return finish({ available: false, complete: true })
    }
    if (args.collection !== undefined) {
      if (typeof args.collection !== 'string' || !record(source) || !own(source, args.collection) || !Array.isArray(source[args.collection])) throw Error('unknown or non-array assessment collection')
      source = source[args.collection]
    }
  }
  if (args.itemPointer !== undefined) return valueResponse(workflowJsonPointer(source, args.itemPointer as string), locator(args.itemPointer as string, args.collection as string | undefined))
  if (Array.isArray(source)) return page(source, section === 'workset' ? item => fieldPreview(item as WorkflowContext['fields'][number]) : undefined, {}, args.collection as string | undefined)
  if (section === 'assessment') {
    if (args.offset !== undefined || args.limit !== undefined) throw Error('assessment pagination requires an explicit array collection')
    const full = { assessmentFeedback: source, available: true, complete: true }
    if (size({ ...base, ...full }) <= workflowContextResponseByteLimit) return finish(full)
    const entries = Object.entries(source as Record<string, unknown>)
    return finish({ available: true, complete: false, summaryOmitted: true, status: request.assessmentFeedback!.status, collections: entries.filter(([, value]) => Array.isArray(value)).map(([name, value]) => ({ name, total: (value as unknown[]).length })), valueReads: entries.filter(([, value]) => !Array.isArray(value)).map(([name]) => ({ itemPointer: `/${name.replaceAll('~', '~0').replaceAll('/', '~1')}` })), nextRead: { section: 'assessment', collection: 'findings', offset: 0, limit: 20 } })
  }
  return valueResponse(source, locator(''))
}
