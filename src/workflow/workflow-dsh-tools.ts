import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createWorkflowToolSession, workflowToolNames, workflowContextPageBounds } from './workflow-tool-session.js'
import { workflowRedactor, type DelegationRequest } from './workflow-delegation.js'
import { validateWorkflowActorContextPolicy } from './workflow-context-policy.js'
import { workflowContextSections } from './workflow-context-reader.js'
import { workflowSourceSelectionProperties } from './workflow-source-selection.js'

interface ToolExecution { name: string; callId: string; arguments: unknown; signal?: AbortSignal; concludeTurn(): void }
interface ToolResult { isError: boolean; value?: unknown; content: unknown[] }
interface Context {
  provide?(name: string, value: unknown): unknown
  tools: {
    register(definition: object): unknown
    restrict(filter: { allow: string[] }): unknown
    guard(fn: (exec: ToolExecution) => string | undefined): unknown
  }
  on(name: 'tools/post-execute', fn: (exec: ToolExecution, result: ToolResult, next: () => Promise<unknown>) => Promise<unknown>): unknown
  on(name: 'agent/created', fn: (event: { agent: { ctx: { tools: { restrict(filter: { allow: string[] }): unknown } } } }) => void): unknown
}
export const name = 'dsh-med-workflow-tools'
export const inject = ['tools']
export async function apply(ctx: Context, config: { requestPath?: string; runtimeVersion?: string }): Promise<void> {
  if (!config.requestPath || !config.runtimeVersion) throw new Error('workflow plugin requires a local request and runtime version')
  const requestBytes = await readFile(config.requestPath, 'utf8')
  const request = JSON.parse(requestBytes) as DelegationRequest
  if (request.submission !== 'structured' || !request.runId || !request.contractSha256) throw new Error('invalid workflow tool session request')
  const actorContextPolicy = validateWorkflowActorContextPolicy(request.actorContextPolicy)
  const session = createWorkflowToolSession(request, { runtimeVersion: config.runtimeVersion, redact: workflowRedactor(process.env) })
  const scalar = { type: 'string' }, ids = { type: 'array', items: scalar }, valueField = { oneOf: [
    { type: 'object', properties: { value: {}, evidenceIds: ids }, required: ['value', 'evidenceIds'], additionalProperties: false },
    { type: 'object', properties: { valueFrom: { type: 'object', properties: { artifactId: scalar, ...workflowSourceSelectionProperties, wrapAnswer: { type: 'boolean' } }, required: ['artifactId', 'pointer'], additionalProperties: false }, evidenceIds: ids }, required: ['valueFrom'], additionalProperties: false },
  ] }
  // Concrete capability field schemas avoid an unbounded dictionary and preserve exact task names.
  const claimSchemas = request.contract.requiredCapabilities.map(capability => ({ type: 'object', properties: { capabilityId: { type: 'string', const: capability.id }, fields: { type: 'object', properties: Object.fromEntries(capability.evidenceFields.map(field => [field, valueField])), additionalProperties: false } }, required: ['capabilityId', 'fields'], additionalProperties: false }))
  // This opt-in representation shares a value schema; it does not broaden runtime acceptance.
  // Keep every original field revisable rather than hiding retained fields from the tool.
  const compactClaimSchema = { type: 'object', properties: { capabilityId: { type: 'string', enum: request.contract.requiredCapabilities.map(capability => capability.id) }, fields: { type: 'object', description: `Exact allowed field names by capability (enforced at submission): ${JSON.stringify(Object.fromEntries(request.contract.requiredCapabilities.map(capability => [capability.id, capability.evidenceFields])))}`, additionalProperties: valueField } }, required: ['capabilityId', 'fields'], additionalProperties: false }
  const contextFields = [...new Set(request.contract.requiredCapabilities.flatMap(capability => capability.evidenceFields.map(field => `${capability.id}.${field}`)))]
  const schemas: Record<string, object> = {
    workflow_submit_result: { type: 'object', properties: { status: { type: 'string', enum: ['submitted', 'blocked', 'needs-input'] }, summary: scalar, preserveFields: ids, reviseFields: ids, claims: { type: 'array', items: actorContextPolicy ? compactClaimSchema : claimSchemas.length === 1 ? claimSchemas[0] : { oneOf: claimSchemas } } }, required: ['status', 'summary', 'claims'], additionalProperties: false },
    workflow_read_artifact: { type: 'object', properties: { artifactId: scalar, offset: { type: 'integer' }, length: { type: 'integer' }, ...workflowSourceSelectionProperties }, required: ['artifactId'], additionalProperties: false },
    workflow_read_context: { type: 'object', properties: { field: { ...scalar, ...(contextFields.length ? { enum: contextFields } : {}) }, pointer: scalar, offset: { type: 'integer', minimum: workflowContextPageBounds.minimumOffset, default: workflowContextPageBounds.defaultOffset, description: 'Context fields/artifacts page offset only.' }, limit: { type: 'integer', minimum: workflowContextPageBounds.minimumLimit, maximum: workflowContextPageBounds.maximumLimit, default: workflowContextPageBounds.defaultLimit, description: 'Context fields/artifacts page size only.' }, documentId: { type: 'string', maxLength: 512, description: 'Exact known document ID, pmid:/pubmed: identifier, PMC-prefixed PMCID, pmcid: identifier, or DOI. No title or fuzzy matching; mutually exclusive with field/pointer.' }, documentOffset: { type: 'integer', minimum: workflowContextPageBounds.minimumOffset, default: workflowContextPageBounds.defaultOffset, description: 'Independent knownDocuments witness page offset.' }, documentLimit: { type: 'integer', minimum: workflowContextPageBounds.minimumLimit, maximum: workflowContextPageBounds.maximumLimit, default: workflowContextPageBounds.defaultLimit, description: 'Independent knownDocuments witness page size.' } }, allOf: [{ not: { required: ['field', 'documentId'] } }, { not: { required: ['pointer', 'documentId'] } }], additionalProperties: false },
    workflow_http_get: { type: 'object', properties: { url: scalar }, required: ['url'], additionalProperties: false },
    workflow_request_execution: { type: 'object', properties: { reason: scalar }, required: ['reason'], additionalProperties: false },
  }
  if (actorContextPolicy?.reader === 'sectioned-v1') {
    const schema = schemas.workflow_read_context as { properties: Record<string, object> }
    Object.assign(schema.properties, {
      section: { type: 'string', enum: workflowContextSections, description: 'Choose exactly one context section. Default overview returns counts and workset navigation only; field implies fields, documentId implies documents.' },
      collection: { type: 'string', maxLength: 128, description: 'Assessment array name, e.g. findings, remainingGoals or preservableFields; documents also supports diagnostics. Pagination applies only to the named collection.' },
      itemPointer: { type: 'string', maxLength: 4096, description: 'RFC6901 pointer inside the chosen section or assessment collection. Reads exact stored navigation/diagnosis data, not scientific source evidence. Do not combine with page offsets.' },
      offset: { type: 'integer', minimum: 0, description: 'Page offset inside this section only; do not use with field/itemPointer.' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Requested item count in one section; actual page may shrink to stay within 24KB. Follow returned nextOffset.' },
      documentOffset: { type: 'integer', minimum: 0, description: 'Documents-only alias for offset. Do not combine with offset/limit.' },
      documentLimit: { type: 'integer', minimum: 1, maximum: 50, description: 'Documents-only alias for limit. Do not combine with offset/limit.' },
      byteOffset: { type: 'integer', minimum: 0, description: 'With field/itemPointer, read a fragment of the exact serialized JSON value; follow nextByteOffset. UTF8 boundary required.' },
      byteLength: { type: 'integer', minimum: 1, maximum: 8192, description: 'Requested serialized JSON fragment bytes, default4096. A fragment is not a complete value or scientific proof.' },
    })
  }
  for (const tool of workflowToolNames) ctx.tools.register({
    name: tool,
    description: tool === 'workflow_submit_result' ? 'Submit task fields as JSON values with observed evidence IDs. Unchanged auto-retained fields can be omitted. reviseFields permits an explicit correction; preserveFields optionally restores recorded checked values. valueFrom accepts the exact sourceSelection returned by workflow_read_artifact, including explicit JSON decodings and a stringRange, without retyping source text; wrapAnswer is optional. All claims are rechecked. Writes the report and ends this turn.' : tool === 'workflow_http_get' ? 'GET a public HTTPS source; archives exact bytes, digest, retrieval time and version; returns an artifact ID.' : tool === 'workflow_read_artifact' ? 'Read observed evidence by ID, with a raw byte window OR a JSON pointer. Optional explicit decodings parse complete returned JSON strings; stringRange reads an exact final string window (UTF16 code units). Initial sectioned byte reads include sourceIndex with executable selectors into the actual returned data. Follow nextRead and reuse returned sourceSelection in valueFrom. Window completeness never establishes full-publication reading or scientific support.' : tool === 'workflow_read_context' ? actorContextPolicy?.reader === 'sectioned-v1' ? 'Read one byte-bounded context section. Default overview contains counts/workset keys only. Use section fields/artifacts/documents/assessment for independent pages, field for a previous answer, and assessment collection for complete diagnostics. Follow nextOffset or itemPointer/byteOffset for omitted large items. Context previews never replace original scientific artifact reads.' : 'Read persisted fields and source-derived knownDocuments. field and documentId are exclusive. offset/limit paginate context fields/artifacts; documentOffset/documentLimit independently paginate document witnesses (default 20). Identifiers and previews are navigation, not scientific support; follow the recorded artifact locator to read actual source bytes. Recorded field checks are not independent scientific review.' : 'Explain why existing evidence is insufficient and request a bounded execution phase. Ends this turn.',
    parameters: schemas[tool],
    output: { schema: {}, render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args: unknown, exec: ToolExecution) => {
      const value = await session.call(tool, args, exec.signal)
      if (session.terminal) exec.concludeTurn()
      return value
    },
  })
  const visible = request.continuation?.mode === 'output-only' ? ['workflow_submit_result', 'workflow_read_artifact', ...(request.context ? ['workflow_read_context'] : []), 'workflow_request_execution'] : request.executionToolNames
  if (visible) ctx.on('agent/created', ({ agent }) => { agent.ctx.tools.restrict({ allow: visible }) })
  ctx.tools.guard(exec => session.guard(exec.name, exec.arguments))
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const artifact = await session.captureNative(exec.name, String(exec.callId), exec.arguments, result)
    if (!artifact) return await next()
    return { kind: 'accept', content: [...result.content, { type: 'text', text: `Runtime-observed evidence artifact (do not create your own manifest): ${JSON.stringify(artifact)}` }] }
  })
  if (request.nativeExecution) {
    if (typeof ctx.provide !== 'function') throw Error('Native workflow requires an explicit tools-ready service')
    ctx.provide('dshMedWorkflowToolsReady', { requestPath: config.requestPath, requestSha256: createHash('sha256').update(requestBytes).digest('hex'), runId: request.runId, round: request.round, phase: request.continuation?.mode ?? 'execute', contractSha256: request.contractSha256 })
  }
}
