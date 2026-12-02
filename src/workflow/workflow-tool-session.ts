// LOCKED: false
import { createHash, randomUUID } from 'node:crypto'
import { appendFile, link, lstat, readFile, unlink, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep, isAbsolute } from 'node:path'
import { assertWorkflowPath, workflowJsonFileLimit, type DelegationRequest } from './workflow-delegation.js'
import type { EvidenceArtifact, EvidenceClaimField, EvidenceReport } from '../relations/evidence-verifier.js'
import { workflowHttpGet } from './workflow-http.js'
import { preservedContextField, submittedContextField, readRequestContext, workflowJsonPointer } from './workflow-context.js'
import { buildWorkflowDocumentIndex } from './workflow-document-index.js'
import { workflowSourceIndex } from './workflow-source-index.js'
import { readWorkflowContextSection } from './workflow-context-reader.js'
import { workflowDelegationPolicy } from '../metaharness/task-contract.js'
import { resolveWorkflowSourceSelector, selectWorkflowSourceValue, workflowSourceStringWindow, workflowSourceReadByteLimit } from './workflow-source-selection.js'

const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const record = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
export const workflowContextPageBounds = Object.freeze({ minimumOffset: 0, defaultOffset: 0, minimumLimit: 1, maximumLimit: 50, defaultLimit: 20 })
const documentQuery = (value: unknown): { kind: 'pmid' | 'pmcid' | 'doi'; id: string } => {
  if (typeof value !== 'string' || value.length > 512) throw Error('documentId requires an exact pubmed:/pmid:, PMCID/pmcid:, or doi: identifier')
  const text = value.trim()
  const pmid = /^(?:pubmed|pmid):([1-9]\d{0,11})$/i.exec(text)
  if (pmid) return { kind: 'pmid', id: pmid[1]! }
  const pmcid = /^(?:(?:pmc|pmcid):)?(PMC[1-9]\d{0,11})$/i.exec(text)
  if (pmcid) return { kind: 'pmcid', id: pmcid[1]!.toUpperCase() }
  const doi = text.replace(/^(?:doi:|https:\/\/doi\.org\/)/i, '')
  if (/^10\.\d{4,9}\/\S+$/i.test(doi)) return { kind: 'doi', id: doi.toLowerCase() }
  throw Error('documentId requires an exact pubmed:/pmid:, PMCID/pmcid:, or doi: identifier; title matching is not supported')
}
export const workflowToolNames = ['workflow_submit_result', 'workflow_read_artifact', 'workflow_read_context', 'workflow_http_get', 'workflow_request_execution'] as const

/** One execution-owned registry; callers cannot choose hashes, timestamps or replacement artifact IDs. */
export function createWorkflowToolSession(request: DelegationRequest, options: { runtimeVersion: string; http?: typeof workflowHttpGet; redact?: (text: string) => string }) {
  const directory = resolve(request.reportPath, '..'), artifacts = new Map<string, EvidenceArtifact>((request.continuation?.artifacts ?? []).map(item => [item.id, structuredClone(item)]))
  let terminal = false, httpRequests = 0, pendingArtifacts = 0
  const mode = request.continuation?.mode ?? 'execute', redact = options.redact ?? (s => s)
  const receipts = join(directory, 'tool-receipts.jsonl')
  const { maxHttpAttempts } = workflowDelegationPolicy(request.contract)
  const log = async (event: unknown): Promise<void> => {
    await assertWorkflowPath(directory, true)
    try { await assertWorkflowPath(receipts) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    await appendFile(receipts, redact(JSON.stringify({ at: new Date().toISOString(), ...event as object })) + '\n', { mode: 0o600 })
  }
  async function localArtifact(item: EvidenceArtifact): Promise<Buffer> {
    const path = resolve(request.artifactRoot, item.rawResponsePath), local = relative(request.artifactRoot, path)
    if (!local || local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)) throw new Error('artifact path escapes run root')
    await assertWorkflowPath(path)
    const bytes = await readFile(path)
    if (hash(bytes) !== item.rawResponseSha256) throw new Error('artifact digest changed')
    return bytes
  }
  async function saveArtifact(bytes: Buffer, identity: Pick<EvidenceArtifact, 'source' | 'provider' | 'toolName' | 'toolVersion' | 'url'>, origin: object): Promise<EvidenceArtifact> {
    if (terminal) throw new Error('round already submitted')
    await assertWorkflowPath(join(directory, 'raw'), true)
    if (bytes.length > 2_000_000 || artifacts.size + pendingArtifacts >= 500) throw new Error('artifact budget exceeded')
    const id = `observed-${randomUUID()}`, path = join(directory, 'raw', `${id}.json`)
    const artifact: EvidenceArtifact = { id, ...identity, retrievedAt: new Date().toISOString(), rawResponsePath: relative(request.artifactRoot, path), rawResponseSha256: hash(bytes) }
    pendingArtifacts++
    try {
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
      artifacts.set(id, artifact)
    } finally {pendingArtifacts--}
    await log({ kind: 'artifact-created', artifact, origin })
    return artifact
  }
  function guard(name: string, args?: unknown): string | undefined {
    if (terminal) return 'Round already submitted; no further tool actions allowed.'
    if (mode === 'output-only' && !['workflow_submit_result', 'workflow_read_artifact', 'workflow_read_context', 'workflow_request_execution'].includes(name)) return 'Output-only continuation: execution and new HTTP calls are denied. Read existing evidence, submit missing fields, or request bounded execution.'
    if (mode === 'execute' && request.executionToolNames && !request.executionToolNames.includes(name)) return 'This task explicitly limits execution to its approved tool names.'
    const rule = request.toolArgumentAllowlist?.[name]
    if (rule && (!record(args) || typeof args[rule.argument] !== 'string' || !rule.values.includes(args[rule.argument] as string))) return 'This task explicitly limits the gateway target argument to its approved values.'
    if (name === 'run_code') return 'Workflow uses explicit native dispatch; nested code transport is unavailable.'
    return undefined
  }
  /** 数据：本轮完整回执；算法：校验大小并独占发布，最后提交 handoff，失败时只回滚本次发布的文件。 */
  async function publishRound(files: Array<[string, unknown]>): Promise<void> {
    await assertWorkflowPath(directory, true)
    const rows = files.map(([path, value]) => {
      const bytes = JSON.stringify(value, null, 2)
      if (Buffer.byteLength(bytes) > workflowJsonFileLimit) throw Error('workflow JSON exceeds 2 MB')
      return {path, bytes, temporary:join(directory,'.round-'+randomUUID()+'.tmp'), linked:false}
    })
    try {
      for (const row of rows) await writeFile(row.temporary,row.bytes,{flag:'wx',mode:0o600})
      for (const row of rows) {
        await link(row.temporary,row.path)
        row.linked=true
      }
    } catch (error) {
      const rolledBack = await Promise.allSettled(rows.filter(row=>row.linked).map(async row=>{
        const [source,target]=await Promise.all([lstat(row.temporary),lstat(row.path)])
        if(source.dev===target.dev&&source.ino===target.ino) await unlink(row.path)
      }))
      const failed=rolledBack.filter(result=>result.status==='rejected')
      if(failed.length) throw new AggregateError([error,...failed.map(result=>result.reason)],'Workflow output publication and rollback failed',{cause:error})
      throw error
    } finally {
      await Promise.allSettled(rows.map(row=>unlink(row.temporary)))
    }
  }
  /** 数据：本轮标识与提交状态；算法：绑定提交到现有任务契约。 */
  const handoff = (status: string, summary: string) => ({schemaVersion:1,kind:'dsh-workflow-handoff',
    runId:request.runId,round:request.round,contractSha256:request.contractSha256,status,summary})
  async function call(name: string, value: unknown, signal?: AbortSignal): Promise<unknown> {
    const denial = guard(name, value); if (denial) { await log({ kind: 'denied', name, reason: denial }); throw new Error(denial) }
    if (!record(value)) throw new Error('workflow tool arguments must be an object')
    if (name === 'workflow_read_context') {
      if (!request.context) throw Error('no persisted context is available in this request')
      const context = await readRequestContext(request.artifactRoot, request.context, request.runId, request.contractSha256)
      if (request.actorContextPolicy?.reader === 'sectioned-v1') {
        const result = await readWorkflowContextSection(request, context, [...artifacts.values()], value)
        await log({ kind: value.documentId === undefined ? 'context-read' : 'context-document-read', section: result.section, ...(value.field !== undefined ? { field: value.field } : {}), ...(value.documentId !== undefined ? { documentId: value.documentId } : {}), ...(value.itemPointer !== undefined ? { itemPointer: value.itemPointer } : {}) })
        return result
      }
      if (value.documentId !== undefined && (value.field !== undefined || value.pointer !== undefined)) throw Error('documentId cannot be combined with a context field or value pointer')
      const documentOffset = value.documentOffset ?? workflowContextPageBounds.defaultOffset, documentLimit = value.documentLimit ?? workflowContextPageBounds.defaultLimit
      if (!Number.isInteger(documentOffset) || Number(documentOffset) < workflowContextPageBounds.minimumOffset || !Number.isInteger(documentLimit) || Number(documentLimit) < workflowContextPageBounds.minimumLimit || Number(documentLimit) > workflowContextPageBounds.maximumLimit) throw Error('document page outside bounds')
      const query = value.documentId === undefined ? undefined : documentQuery(value.documentId)
      // Prioritize actual observations cited by the requested/unresolved fields,
      // then recent observations. This is navigation, never a scientific ranking.
      const priorityIds = new Set(context.fields.filter(field => value.field !== undefined ? field.key === value.field : field.status !== 'field-checked').flatMap(field => field.currentEvidenceIds))
      const orderedArtifacts = [...artifacts.values()].reverse().sort((a, b) => Number(priorityIds.has(b.id)) - Number(priorityIds.has(a.id)))
      const index = await buildWorkflowDocumentIndex(orderedArtifacts.slice(0, 128), request.artifactRoot, { limit: 100, ...(query ? { query: query.id } : {}) })
      const documents = query ? index.documents.filter(document => document[query.kind] === query.id) : index.documents
      const knownDocuments = documents.slice(Number(documentOffset), Number(documentOffset) + Number(documentLimit))
      const nextOffset = Number(documentOffset) + knownDocuments.length
      const documentPage = { offset: documentOffset, limit: documentLimit, total: documents.length, totalScope: 'bounded-index-witnesses', ...(nextOffset < documents.length ? { nextOffset } : {}), truncated: index.truncated || orderedArtifacts.length > 128, omittedArtifacts: Math.max(0, orderedArtifacts.length - 128), boundary: index.boundary, diagnostics: index.diagnostics }
      if (query) {
        if (value.offset !== undefined || value.limit !== undefined) throw Error('documentId uses documentOffset/documentLimit; offset/limit paginate context fields/artifacts only')
        await log({ kind: 'context-document-read', documentId: value.documentId, offset: documentOffset, limit: documentLimit })
        return { knownDocuments, documentPage }
      }
      if (value.field !== undefined) {
        const field = context.fields.find(field => field.key === value.field)
        if (!field) {
          const detail = redact(JSON.stringify({ code: 'unknown-context-field', field: typeof value.field === 'string' ? value.field.slice(0, 120) : null, detail: 'unknown context field; use an exact qualified field key or omit field to read a bounded page', validFields: context.fields.slice(0, workflowContextPageBounds.maximumLimit).map(item => item.key), totalFields: context.fields.length, allowedNextActions: ['read-context-with-exact-field', 'read-context-page'] }))
          await log({ kind: 'context-read-rejected', name, detail })
          throw Error(detail)
        }
        const previous = await submittedContextField(request.artifactRoot, context, field.key)
        if (value.pointer !== undefined && typeof value.pointer !== 'string') throw Error('invalid context value pointer')
        const selected = previous ? workflowJsonPointer(previous.value, value.pointer as string ?? '') : undefined
        const includeValue = selected !== undefined && Buffer.byteLength(JSON.stringify(selected), 'utf8') <= 24000
        await log({ kind: 'context-read', field: field.key })
        return { boundary: context.boundary, semanticReview: context.semanticReview, ...(request.assessmentFeedback ? { assessmentFeedback: request.assessmentFeedback } : {}), field, valueRole: 'previous-agent-submission-not-source-evidence', ...(includeValue ? { lastSubmittedValue: selected } : { valueOmitted: true, reason: previous ? 'Use a narrower context pointer for a large value' : 'No prior submission' }), artifacts: context.artifacts.filter(artifact => field.currentEvidenceIds.includes(artifact.id)), knownDocuments, documentPage }
      }
      if (value.pointer !== undefined) throw Error('context value pointer requires a field')
      const offset = value.offset ?? workflowContextPageBounds.defaultOffset, limit = value.limit ?? workflowContextPageBounds.defaultLimit
      if (!Number.isInteger(offset) || Number(offset) < workflowContextPageBounds.minimumOffset || !Number.isInteger(limit) || Number(limit) < workflowContextPageBounds.minimumLimit || Number(limit) > workflowContextPageBounds.maximumLimit) throw Error('context page outside bounds')
      await log({ kind: 'context-read', offset, limit })
      return { boundary: context.boundary, semanticReview: context.semanticReview, ...(request.assessmentFeedback ? { assessmentFeedback: request.assessmentFeedback } : {}), execution: context.execution, fields: context.fields.slice(Number(offset), Number(offset) + Number(limit)), artifacts: context.artifacts.slice(Number(offset), Number(offset) + Number(limit)), totalFields: context.fields.length, totalArtifacts: context.artifacts.length, recentFailures: context.failures.slice(-8), knownDocuments, documentPage }
    }
    if (name === 'workflow_read_artifact') {
      if (typeof value.artifactId !== 'string' || !artifacts.has(value.artifactId)) throw new Error('unknown existing artifact ID')
      const item = artifacts.get(value.artifactId)!, bytes = await localArtifact(item)
      if (value.decodings !== undefined || value.stringRange !== undefined) {
        if (typeof value.pointer !== 'string' || value.offset !== undefined || value.length !== undefined) throw Error('source selections require a JSON pointer and cannot combine raw byte windows')
        const raw: unknown = JSON.parse(bytes.toString('utf8'))
        const native = item.source.startsWith('native-tool:') || record(raw) && ('value' in raw || 'content' in raw) && 'arguments' in raw
        const resolved = resolveWorkflowSourceSelector(raw, { pointer: value.pointer, ...(value.decodings !== undefined ? { decodings: value.decodings } : {}), ...(value.stringRange !== undefined ? { stringRange: value.stringRange } : {}) }, native)
        const make = (length?: number) => {
          const selected = resolved.range ? workflowSourceStringWindow(resolved.value as string, { ...resolved.range, length: length ?? resolved.range.length }) : undefined
          const selector = { artifactId: item.id, ...resolved.selector, ...(selected ? { stringRange: selected.stringRange } : {}) }
          let nextRead: Record<string, unknown> | undefined
          if (selected?.nextStart !== undefined) {
            const text = resolved.value as string, start = selected.nextStart
            let nextLength = Math.min(resolved.range!.length, text.length - start)
            const end = start + nextLength
            if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!) && /[\uDC00-\uDFFF]/.test(text[end]!)) nextLength = nextLength === 1 ? 2 : nextLength - 1
            nextRead = { artifactId: item.id, ...resolved.selector, stringRange: { ...resolved.range!, start, length: nextLength } }
          }
          return { artifact: item, ...(selected ? { text: selected.value, totalCharacters: selected.totalCharacters, windowComplete: selected.windowComplete, truncated: selected.truncated, ...(nextRead ? { nextStart: selected.nextStart, nextRead } : {}) } : { value: resolved.value, truncated: false }), sourceSelection: selector, parentRawSha256: item.rawResponseSha256, selectedSha256: selected?.selectedSha256 ?? hash(JSON.stringify(resolved.value)), truncationScope: 'selected-returned-value-only', sourceCompleteness: 'not-inferred; inspect the original provider response', boundary: 'Exact source projection; a bounded string window does not establish full-publication reading or scientific support.' }
        }
        if (resolved.range) {
          if (resolved.range.start > (resolved.value as string).length) throw Error('source stringRange exceeds returned string')
          resolved.range.length = Math.min(resolved.range.length, (resolved.value as string).length - resolved.range.start)
          if (!resolved.range.length) throw Error('source stringRange has no remaining characters; use the exact pointer to read an empty returned value')
        }
        let response = make()
        if (Buffer.byteLength(JSON.stringify(response)) > workflowSourceReadByteLimit && resolved.range) {
          let low = 0, high = resolved.range.length
          while (low < high) {
            const middle = Math.ceil((low + high) / 2), end = resolved.range.start + middle, text = resolved.value as string
            const length = end > 0 && end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!) && /[\uDC00-\uDFFF]/.test(text[end]!) ? middle - 1 : middle
            if (Buffer.byteLength(JSON.stringify(make(length))) <= workflowSourceReadByteLimit) low = middle
            else high = middle - 1
          }
          const end = resolved.range.start + low, text = resolved.value as string
          const length = end > 0 && end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!) && /[\uDC00-\uDFFF]/.test(text[end]!) ? low - 1 : low
          if (length === 0 && resolved.range.length > 0) throw Error('source response metadata leaves no room for one complete source character; use a narrower selector')
          response = make(length)
        }
        if (Buffer.byteLength(JSON.stringify(response)) > workflowSourceReadByteLimit) throw Error('selected source response exceeds read bound; use a stringRange or narrower pointer')
        await log({ kind: 'artifact-read', artifactId: item.id, sourceSelection: response.sourceSelection, parentRawSha256: response.parentRawSha256, selectedSha256: response.selectedSha256 })
        return response
      }
      if (value.pointer !== undefined) {
        if (typeof value.pointer !== 'string' || value.offset !== undefined || value.length !== undefined) throw Error('JSON pointer reading cannot be mixed with byte windows')
        const selected = workflowJsonPointer(JSON.parse(bytes.toString('utf8')), value.pointer)
        if (Buffer.byteLength(JSON.stringify(selected), 'utf8') > 24000) throw Error('selected JSON value exceeds read bound; use a narrower pointer')
        await log({ kind: 'artifact-read', artifactId: item.id, pointer: value.pointer })
        return { artifact: item, pointer: value.pointer, value: selected, truncated: false }
      }
      const offset = value.offset ?? 0, length = value.length ?? 24_000
      if (!Number.isInteger(offset) || Number(offset) < 0 || Number(offset) > bytes.length || !Number.isInteger(length) || Number(length) < 1 || Number(length) > 24_000) throw new Error('artifact read offset/length outside bounds')
      if (request.actorContextPolicy?.reader === 'sectioned-v1') {
        const start = Number(offset), requestedLength = Number(length)
        if (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) throw Error('artifact offset must be a UTF8 boundary')
        const sourceIndex = start === 0 ? workflowSourceIndex(bytes) : undefined
        const boundary = (end: number) => { while (end > start && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--; return end }
        const nextLength = (end: number) => {
          let firstEnd = end + 1
          while (firstEnd < bytes.length && (bytes[firstEnd]! & 0xc0) === 0x80) firstEnd++
          return Math.max(requestedLength, firstEnd - end)
        }
        const make = (end: number) => ({ artifact: item, offset: start, length: end - start, totalBytes: bytes.length, text: bytes.subarray(start, end).toString('utf8'), truncated: end < bytes.length, ...(sourceIndex ? { sourceIndex } : {}), ...(end < bytes.length ? { nextRead: { artifactId: item.id, offset: end, length: nextLength(end) } } : {}) })
        let end = boundary(Math.min(bytes.length, start + requestedLength)), response = make(end)
        if (Buffer.byteLength(JSON.stringify(response)) > workflowSourceReadByteLimit) {
          let low = start, high = end
          while (low < high) { const middle = Math.ceil((low + high) / 2); if (Buffer.byteLength(JSON.stringify(make(boundary(middle)))) <= workflowSourceReadByteLimit) low = middle; else high = middle - 1 }
          end = boundary(low); response = make(end)
        }
        if (Buffer.byteLength(JSON.stringify(response)) > workflowSourceReadByteLimit || end <= start && start < bytes.length) throw Error('artifact response exceeds bound; use a narrower source selector')
        await log({ kind: 'artifact-read', artifactId: item.id, offset: start, length: end - start, sourceIndexDelivered: !!sourceIndex })
        return response
      }
      await log({ kind: 'artifact-read', artifactId: item.id, offset, length })
      return { artifact: item, offset, totalBytes: bytes.length, text: bytes.subarray(Number(offset), Number(offset) + Number(length)).toString('utf8'), truncated: bytes.length > Number(offset) + Number(length) }
    }
    if (name === 'workflow_http_get') {
      if (typeof value.url !== 'string' || httpRequests >= maxHttpAttempts) throw new Error(`public HTTP GET budget is ${maxHttpAttempts} transport attempts per execution round`)
      try {
        const reply = await (options.http ?? workflowHttpGet)(value.url, signal, { maxAttempts: maxHttpAttempts - httpRequests, onAttempt: () => {
          // DNS/transport preparation may yield: reserve each actual attempt atomically here.
          if (httpRequests >= maxHttpAttempts) throw Error(`public HTTP GET budget is ${maxHttpAttempts} transport attempts per execution round`)
          httpRequests++
        } })
        const artifact = await saveArtifact(reply.bytes, { source: reply.url, provider: new URL(reply.url).hostname, toolName: 'workflow_http_get', toolVersion: `node-${process.versions.node}/workflow-http-v1`, url: reply.url }, { kind: 'http-observation', transport: reply.transport, attempts: reply.attempts, status: reply.status })
        return { artifact, status: reply.status, contentType: reply.contentType, text: reply.bytes.subarray(0, 24_000).toString('utf8'), truncated: reply.bytes.length > 24_000 }
      } catch (error) { await log({ kind: 'http-failed', url: value.url, detail: error instanceof Error ? error.message : String(error) }); throw error }
    }
    if (name === 'workflow_request_execution') {
      if (mode !== 'output-only' || typeof value.reason !== 'string' || value.reason.trim().length < 8) throw new Error('execution requests require an output-only phase and a concrete reason')
      await publishRound([[request.handoffPath,handoff('request-execution',value.reason)]])
      terminal = true
      await log({ kind: 'execution-requested', reason: value.reason })
      return { submitted: true, requestExecution: true }
    }
    if (name !== 'workflow_submit_result') throw new Error('unknown workflow tool')
    if (!['submitted', 'blocked', 'needs-input'].includes(String(value.status)) || typeof value.summary !== 'string' || !value.summary.trim() || value.summary.length > 8000 || !Array.isArray(value.claims)) throw new Error('submit requires status, summary, claims array')
    const claims = new Map<string, EvidenceReport['claims'][number]>()
    for (const retained of request.continuation?.retainedClaims ?? []) claims.set(retained.capabilityId, structuredClone(retained))
    const allFields = request.contract.requiredCapabilities.flatMap(capability => capability.evidenceFields.map(field => `${capability.id}.${field}`))
    const list = (input: unknown, name: string): string[] => {
      if (input === undefined) return []
      if (!Array.isArray(input) || input.some(key => typeof key !== 'string' || !allFields.includes(key)) || new Set(input).size !== input.length) throw Error(`invalid ${name}`)
      return input as string[]
    }
    const preserve = list(value.preserveFields, 'preserveFields'), revise = list(value.reviseFields, 'reviseFields')
    if (preserve.some(key => revise.includes(key))) throw Error('a field cannot be preserved and revised together')
    if (preserve.length) {
      if (!request.context) throw Error('preserving fields requires a recorded context')
      const context = await readRequestContext(request.artifactRoot, request.context, request.runId, request.contractSha256)
      for (const key of preserve) {
        const entry = context.fields.find(field => field.key === key)!, field = await preservedContextField(request.artifactRoot, context, key)
        const claim = claims.get(entry.capabilityId) ?? { capabilityId: entry.capabilityId, fields: {} }
        Object.defineProperty(claim.fields, entry.field, { value: field, enumerable: true, configurable: true, writable: true }); claims.set(entry.capabilityId, claim)
      }
    }
    for (const capability of request.contract.requiredCapabilities) for (const field of capability.evidenceFields) if (revise.includes(`${capability.id}.${field}`)) delete claims.get(capability.id)?.fields[field]
    const supplied = new Set<string>()
    for (const claim of value.claims) {
      if (!record(claim) || typeof claim.capabilityId !== 'string' || !record(claim.fields) || supplied.has(claim.capabilityId)) throw new Error('invalid or duplicate claim')
      const capability = request.contract.requiredCapabilities.find(item => item.id === claim.capabilityId)
      if (!capability) throw new Error('unknown capability')
      supplied.add(claim.capabilityId)
      const combined = claims.get(claim.capabilityId) ?? { capabilityId: claim.capabilityId, fields: {} }
      for (const [key, field] of Object.entries(claim.fields)) {
        if (!capability.evidenceFields.includes(key) || !record(field) || (('value' in field) === ('valueFrom' in field))) throw new Error(`unknown field or invalid encoding: ${claim.capabilityId}.${key}`)
        let normalized: EvidenceClaimField
        if ('valueFrom' in field) {
          const ref = field.valueFrom
          if (!record(ref) || Object.keys(ref).some(key => !['artifactId', 'pointer', 'wrapAnswer', 'decodings', 'stringRange'].includes(key)) || typeof ref.artifactId !== 'string' || typeof ref.pointer !== 'string' || ref.wrapAnswer !== undefined && typeof ref.wrapAnswer !== 'boolean') throw Error('invalid valueFrom reference')
          const artifact = artifacts.get(ref.artifactId)
          if (!artifact) throw Error(`unobserved artifact reference: ${ref.artifactId}`)
          const raw = JSON.parse((await localArtifact(artifact)).toString('utf8')) as unknown
          if (record(raw) && ('value' in raw || 'content' in raw) && (artifact.source.startsWith('native-tool:') || 'arguments' in raw) && !/^\/(value|content)(\/|$)/.test(ref.pointer)) throw Error('valueFrom must select returned value/content, never request arguments or runtime metadata')
          const selection = selectWorkflowSourceValue(raw, { pointer: ref.pointer, ...(ref.decodings !== undefined ? { decodings: ref.decodings } : {}), ...(ref.stringRange !== undefined ? { stringRange: ref.stringRange } : {}) }, artifact.source.startsWith('native-tool:') || record(raw) && ('value' in raw || 'content' in raw) && 'arguments' in raw)
          const selected = selection.value
          if (Buffer.byteLength(JSON.stringify(selected), 'utf8') > 1_000_000) throw Error('referenced value exceeds submission bound')
          if (field.evidenceIds !== undefined && !Array.isArray(field.evidenceIds)) throw Error('invalid evidenceIds')
          normalized = { value: ref.wrapAnswer ? { answer: selected } : selected, evidenceIds: [...new Set([ref.artifactId, ...(field.evidenceIds as unknown[] ?? [])])] as string[] }
          await log({ kind: 'field-value-resolved', field: `${claim.capabilityId}.${key}`, artifactId: artifact.id, pointer: ref.pointer, wrapAnswer: ref.wrapAnswer === true, valueSha256: hash(JSON.stringify(normalized.value)), ...(ref.decodings !== undefined || ref.stringRange !== undefined ? { sourceSelection: { artifactId: artifact.id, ...selection.selector }, parentRawSha256: artifact.rawResponseSha256, selectedSha256: selection.selectedSha256, selectionRole: 'exact-returned-source-projection-not-semantic-verdict' } : {}) })
        } else {
          if (!Array.isArray(field.evidenceIds)) throw Error('invalid evidenceIds')
          normalized = { value: field.value, evidenceIds: field.evidenceIds as string[] }
        }
        const unknown = normalized.evidenceIds.filter(id => typeof id !== 'string' || !artifacts.has(id))
        if (unknown.length) {
          const detail = redact(`unobserved artifact reference for ${claim.capabilityId}.${key}: ${unknown.slice(0, 8).map(id => String(id).slice(0, 120)).join(', ')}. Known readable artifact IDs (${artifacts.size} total, last 20): ${[...artifacts.keys()].slice(-20).join(', ')}. Origin IDs nested inside archived source metadata are not current observation IDs.`)
          await log({ kind: 'submission-rejected', name: 'workflow_submit_result', detail })
          throw new Error(detail)
        }
        const prior = combined.fields[key]
        if (prior && JSON.stringify(prior) !== JSON.stringify(normalized)) {
          const fieldKey = `${claim.capabilityId}.${key}`, allowedNextActions = ['omit-retained-field', 'explicitly-revise-field']
          const detail = redact(JSON.stringify({ code: 'preserved-field-conflict', field: fieldKey, detail: `passed field is retained: ${fieldKey}; omit this field to keep its recorded value, or explicitly list this exact key in reviseFields and supply corrected evidence`, allowedNextActions }))
          await log({ kind: 'submission-rejected', name, code: 'preserved-field-conflict', field: fieldKey, allowedNextActions, detail })
          throw new Error(detail)
        }
        Object.defineProperty(combined.fields, key, { value: normalized, enumerable: true, configurable: true, writable: true })
      }
      claims.set(claim.capabilityId, combined)
    }
    const referenced = new Set([...claims.values()].flatMap(claim => Object.values(claim.fields).flatMap(field => field.evidenceIds)))
    const manifest = [...referenced].map(id => artifacts.get(id)!)
    for (const artifact of manifest) { if (!artifact) throw new Error('unregistered artifact'); await localArtifact(artifact) }
    const report: EvidenceReport = { schemaVersion: 1, taskContractId: request.contract.id, claims: [...claims.values()] }
    await publishRound([[request.reportPath,report],[request.manifestPath,manifest],[request.handoffPath,handoff(String(value.status),value.summary)]])
    terminal = true
    await log({ kind: 'structured-submission', status: value.status, artifactIds: [...referenced], retainedCapabilities: request.continuation?.retainedClaims.map(item => item.capabilityId) ?? [], preserveFields: preserve, reviseFields: revise })
    return { submitted: true, status: value.status, reportPath: request.reportPath, manifestPath: request.manifestPath }
  }
  async function captureNative(name: string, callId: string, args: unknown, result: { isError: boolean; value?: unknown; content?: unknown }): Promise<EvidenceArtifact | undefined> {
    if (workflowToolNames.includes(name as typeof workflowToolNames[number])) return undefined
    await log({ kind: 'native-result', name, callId, arguments: args, isError: result.isError, ...(result.isError ? { detail: redact(JSON.stringify({ value: result.value, content: result.content })).slice(0, 2000) } : {}) })
    if (result.isError || mode !== 'execute' || terminal) return undefined
    const rule = request.toolArgumentAllowlist?.[name]
    if (rule && guard(name, args)) throw new Error('cannot archive a successful unapproved gateway target')
    const bytes = Buffer.from(redact(JSON.stringify({ name, callId, arguments: args, value: result.value ?? null, content: result.content ?? [] })))
    const gateway = rule && record(args) ? `;approved-gateway-target:${String(args[rule.argument])}` : ''
    return await saveArtifact(bytes, { source: `native-tool:${name}${gateway}`, provider: 'DSH native runtime', toolName: name, toolVersion: `DSH ${options.runtimeVersion}` }, { kind: 'native-dispatch', name, callId, redactedRuntimeObservation: true })
  }
  return { call, guard, captureNative, log, get terminal() { return terminal } }
}
